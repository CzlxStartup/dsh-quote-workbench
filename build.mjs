import { readFile, writeFile } from 'node:fs/promises';
const source = new URL('.', import.meta.url);
const domain = await readFile(new URL('domain.js', source), 'utf8');
const ui = await readFile(new URL('ui.js', source), 'utf8');
const css = await readFile(new URL('style.css', source), 'utf8');
// One self-contained Client factory: no runtime bundler or second React copy.
const dictionary = {};
for (const match of (domain + '\n' + ui).matchAll(/'([^'\n\\]*(?:\\.[^'\n\\]*)*)'/g)) {
  if (/[\u3400-\u9fff]/u.test(match[1])) dictionary[match[1]] = match[1];
}
const english = { ...dictionary, '报价工作台':'Quote workbench', '工厂报价':'Factory Quotes', '报价核算':'Quote calculation', '货代报价':'Freight quotes', '核算记录':'Calculation history', '导出备份':'Export backup', '导入备份':'Import backup', '刷新记录':'Refresh records', '删除':'Delete', '带入核算':'Use in calculation', '人民币采购':'RMB procurement', '美元采购':'USD procurement', '自有工厂倒推':'Factory price reverse calculation', 'AI 报价解析':'AI quote parsing', '解析模型':'Parsing model', '保存':'Save', '刷新模型列表':'Refresh model list', '跟随 Harness 默认模型':'Use the Harness default model', '当前生效':'In effect', '已保存':'Saved', '正在读取可用模型…':'Loading available models…', '已保存，下一次解析立即生效。':'Saved. The next parse uses it immediately.', 'AI 提取字段':'Extract with AI', '已自动填入工厂报价的采购单价、退税率、产品和 CAS，报价含明确数量时同步填入数量；请补充交货地点、运费和汇率。':'Filled the quote price, rebate, product and CAS, plus quantity when the quote states it. Add the delivery place, freight and FX.', '正在解析…':'Parsing…', 'ETD（预计开船日）':'ETD (estimated departure)', 'ETD 只能输入英文字符、数字和标点。':'ETD accepts English letters, digits, spaces and punctuation only.', '界面缩放':'Interface zoom', '含量 / 纯度':'Content / purity', '其他关键质量指标':'Other key quality indicators', '放大':'Zoom in', '缩小':'Zoom out', '放大（Ctrl + =）':'Zoom in (Ctrl + =)', '缩小（Ctrl + -）':'Zoom out (Ctrl + -)', '恢复默认大小（Ctrl + 0）':'Reset size (Ctrl + 0)', 'CAS 关键词':'CAS keyword', '客户名称关键词':'Customer keyword', '清除筛选':'Clear filters', '按 CAS 筛选核算记录':'Filter history by CAS', '按客户名称筛选核算记录':'Filter history by customer', '如 67-68 或 6768':'e.g. 67-68 or 6768', '如 STIM':'e.g. STIM', '输出报价单':'Export quotation', '包含成本数据':'Include costing data', '同时导出内部成本页':'Also export internal costing sheets', '全选当前结果':'Select current results', '清除选择':'Clear selection', '合并输出报价单':'Merge quotation', '选择':'Select', '选择这条核算记录':'Select this calculation', '未匹配工厂':'No matching factory', '勾选同一客户的核算记录后，可合并输出一张报价单。':'Select calculations for the same customer to merge them into one quotation.', '只能合并同一客户的记录；请检查所选记录的客户名称。':'Only calculations for the same customer can be merged. Check the selected customer names.', '请先在 01 选择对应工厂报价。':'Select the matching factory quote in step 01 first.', '请先填写产品名称。':'Enter a product name first.', '生成可编辑的英文 Excel 报价单':'Create an editable English Excel quotation', '报价工作台服务端仍是旧版本，请完全退出并重启 Harness，或重新启用报价工作台插件后再试。':'The quote workbench server is still running an older version. Fully quit and restart Harness, or re-enable the quote workbench plugin, then try again.', '生成英文 Quotation 和内部 Costing 工作表，可直接编辑。':'Creates editable English Quotation and internal Costing sheets.', '沿用原工作台的保险、资金利息及倒推公式；导出的工作簿包含英文 Quotation 和内部 Costing 两个可编辑工作表。':'Same insurance, interest and reverse-calculation formulas as before; the workbook has editable English Quotation and internal Costing sheets.', '导出 Excel 报价单':'Export Excel quotation', '沿用原工作台的保险、资金利息及倒推公式；导出的工作簿包含「报价单」和「成本核算」两个可编辑工作表。':'Same insurance, interest and reverse-calculation formulas as before; the workbook has editable “Quotation” and “Costing” sheets.', '不能包含中文':'Chinese characters are not allowed', '数量只能填写阿拉伯数字':'Quantity must be Arabic digits only' };
Object.assign(english, {
  '未记录产品': 'Product not recorded',
  '备份预检': 'Backup preview',
  '预检明细': 'Backup preview details',
  '关闭预检': 'Close preview',
  '确认全量替换': 'Confirm full replacement',
  '产品目录': 'Product Catalog',
  '同柜方案': 'Container Plans',
  '同柜明细': 'Container Items',
  '读取': 'Read',
  '新增': 'Create',
  '修改': 'Edit',
  '授权方式': 'Authentication method',
  'EspoCRM 站点地址': 'EspoCRM site URL',
  'EspoCRM 个人账号': 'Personal EspoCRM account',
  'OAuth 客户端 ID': 'OAuth client ID',
  'OAuth 回调地址': 'OAuth redirect URI',
  '前往 EspoCRM 授权': 'Authorize in EspoCRM',
  '请在浏览器中登录 EspoCRM 并确认授权，然后返回此页面。': 'Sign in to EspoCRM and approve access in your browser, then return to this page.',
  '打开 EspoCRM 授权链接': 'Open EspoCRM authorization link',
  '可复制的授权链接': 'Authorization link to copy',
  'EspoCRM 授权通过，请核对账号后保存。': 'EspoCRM approved access. Verify the account and save.',
  '已验证账号': 'Verified account',
  '已冻结写入': 'Writes frozen',
  '输入产品名称搜索': 'Search by product name',
  '未找到相似产品，可继续手动输入。': 'No similar products. You can keep typing a custom name.',
  '产品推荐': 'Product suggestions',
  '↑↓ 选择 · Enter 确认': '↑↓ Choose · Enter to confirm',
  '相似': 'Similar',
  '编辑': 'Edit',
  '复制': 'Copy',
  '已复制到新报价草稿，请确认后保存。': 'Copied to a new quote draft. Review it before saving.',
  '已复制到新核算草稿，请确认后保存。': 'Copied to a new calculation draft. Review it before saving.',
  '同柜核算': 'Shared-container calculation',
  '客户与订舱信息': 'Customer and booking details',
  '货代报价来源（选填）': 'Freight quote (optional)',
  '公共费用分摊方式': 'Shared cost allocation',
  '实际分摊方式': 'Allocation basis used',
  '自动': 'Automatic',
  '按净重': 'Net weight',
  '按毛重': 'Gross weight',
  '按体积': 'Volume',
  '按手工比例': 'Manual percentages',
  '各产品均填写体积时按体积分摊，否则使用完整的毛重，最后使用净重。': 'Use volume when supplied for every product, then gross weight if complete, otherwise net weight.',
  '毛重 kg': 'Gross weight (kg)',
  '净重 kg': 'Net weight (kg)',
  '体积 CBM（选填）': 'Volume (CBM, optional)',
  '手工分摊比例 %': 'Allocation (%)',
  '添加产品': 'Add product',
  '移除产品': 'Remove product',
  '分摊与利润': 'Allocation and profit',
  '新建方案': 'New plan',
  '载入同柜样例': 'Load shared-container example',
  '保存方案': 'Save plan',
  '更新方案': 'Update plan',
  '另存为新方案': 'Save as new plan',
  '输出同柜报价单': 'Export shared-container quotation',
  '已保存的同柜方案': 'Saved shared-container plans',
});
const bundle = `// Generated by build.mjs. Edit domain.js, ui.js or style.css.\nwindow.__ModuleLoader__.load({\n id: '@local/quote-workbench',\n factory(require) {\n const React = require('react');\n ${domain.replace(/^export\s+/gm, '')}\n ${ui}\n return { inject: ['slots', 'locale'], apply(ctx) {\n const zh = ${JSON.stringify(dictionary)};\n const en = ${JSON.stringify(english)};\n ctx.effect(() => ctx.locale.register('quote-workbench', 'zh', zh));\n ctx.effect(() => ctx.locale.register('quote-workbench', 'en', en));\n const translate = ctx.locale.bind('quote-workbench');\n const t = text => Object.hasOwn(zh, text) ? translate(text) : text;\n const { App, Icon, Settings } = createUI(React, ctx, t, ${JSON.stringify(css)});\n ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'quote-workbench', order: 7, label: () => t('报价工作台') }, Icon));\n ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'quote-workbench' }, App));\n ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'quote-workbench', order: 60, label: () => t('报价工作台') }, Settings));\n }};\n }\n});\n`;
await writeFile(new URL('client.js', source), bundle);
console.log('Built client.js');
