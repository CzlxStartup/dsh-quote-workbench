# 报价工作台插件 EspoCRM v3 存储协议与主档打通改造方案

| 项目 | 内容 |
| --- | --- |
| 文档日期 | 2026-12-05 |
| 关联基线 | 首期协议文档 [espocrm-storage-sync-requirements.md](espocrm-storage-sync-requirements.md)（`adapterVersion = 2`） |
| 配套 CRM 总方案 | `doc/ai/quote-workbench-field-audit.md`（对应其中**第二步**核心改造与**第三步**询盘明细联动） |
| 涉及插件源码 | `espocrm.js`、`domain.js`、`ui.js`、`build.mjs`（构建生成 `client.js`）、`domain.test.js`、`espocrm.test.js` |

---

## 1. 改造背景与阶段边界

首期集成（`adapterVersion = 2`）将六类 `Qw*` 实体迁入了 EspoCRM，但仍沿用单机时代的四项假设：
1. 备份恢复采用 `datasetId`（`activeGeneration`）整表新建一代并软删除旧代，在多团队共享 CRM 后会导致 CRM `id` 漂移、跨表外键断链及误删其他团队新增记录；
2. 产品目录 `catalogProducts()` 与关联逻辑强依赖非空 `cas` 主键，复配制剂或暂缺 CAS 的标准品无法入库与检索；
3. 前端 `ui.js` 与服务端 `Rules.php` 对绝大多数文本字段一刀切拦截中文（`hasChinese`），阻碍中文标准名/别名、国内港口、包装规格与货代名称录入；
4. 客户、供应商、货代与商机仅保存纯文本，尚未与 CRM 的 `Account`、`Opportunity`、`Lead`、`CrmInquiryItem` 建立结构化关联。

配合 CRM 三阶段重构，插件侧改造集中在**第二步（v3 协议与主档打通，必选同步发布）**与**第三步（询价明细 `CrmInquiryItem` 带入核算，可选增量升级）**；**第一步**为纯 CRM 原生钩子与客户角色加固，插件零改动。

---

## 2. 协议升级与去代际化（第二步核心：`espocrm.js`）

### 2.1 适配器版本门禁（`adapterVersion: 2 -> 3`）
- 将 [espocrm.js](../espocrm.js) 顶部的 `adapterVersion` 由 `2` 升级为 `3`，与 CRM 端 `Store::API_VERSION = 3` 严格对齐。
- 优化 `validateStatus(state)` 版本不匹配提示：
  - 当 `state?.version > adapterVersion` 时，明确提示：`报价工作台插件版本过旧，请升级插件后再连接 CRM。`
  - 当 `state?.version < adapterVersion` 时，明确提示：`CRM 报价工作台扩展尚未升级至 v3，请联系管理员部署后再试。`
- 切换窗口内旧版 v2 客户端在首次 `status` 握手阶段即被安全阻断（HTTP 412 语义），不会向 v3 服务端发送旧结构写请求。

### 2.2 废弃 `datasetId` 整代替换，切换为记录级恢复协议
- **持久主键契约：** 六类业务实体不再使用 `datasetId` 隔离代际；每条记录的 `externalId` 在全表唯一并与 CRM `id` 一对一持久绑定（软删除保留原行，单条恢复沿用 `restore` 动作恢复原 CRM `id`）。
- **增量游标保留：** `status` 与 `list` 继续使用 `revision`（对应服务端 `QwDataset.version`）与 `frozen` 写冻结状态，增量拉取与本地缓存失效逻辑保持不变。
- **备份预检与导入改造（`preflight` / `publish` / `rollback`）：**
  - 废除前端“确认全量替换”语义，改为**按 `externalId`（产品目录兼顾 `code` / `cas`）的记录级差异预检与受控导入**；
  - `preflight` 返回新增数（`creating`）、覆盖更新数（`updating`）、未变更跳过数（`unchanged`）及冲突告警（如 `code` / `cas` 撞车或无权限修改他人记录），**不再全表软删除备份包之外的其他团队记录**；
  - `rollback` 按 `QwBackupBatch` 记录的变更前单行快照回退本次批次新增或修改的记录，不切换 `activeGeneration`，不改变既有记录的 CRM `id`。

### 2.3 OAuth Scope 与权限状态扩展
- 第二步将 `espocrm.js` 的 `oauthScopes` 扩展为：
  ```js
  const oauthScopes = [
      'QwProduct', 'QwFactoryQuote', 'QwFreightQuote',
      'QwCalculation', 'QwContainerPlan', 'QwContainerItem',
      'Account', 'Opportunity', 'Lead',
  ];
  ```
- 第三步上线 `CrmInquiryItem` 后，追加 `'CrmInquiryItem'`（升级后存量 OAuth 个人账号需重新完成一次浏览器授权以获取新 Scope，`status` 返回 `crmPermissions` 供前端按权限决定是否展示 CRM 关联选择器）。

---

## 3. 领域模型与校验规则改造（第二步核心：`domain.js` + `ui.js`）

### 3.1 产品目录 `products`：引入稳定编码 `code`、解耦可选 `cas`
- **新增字段：**
  - `code`（必填文本）：标准产品唯一编码（CRM 端同步维护软删除置空的 `activeCode` 唯一索引）；
  - `aliases`（选填文本）：中文品名、商品名或同义词检索别名；
  - `cas`（改为选填）：有值时继续经 `normalizeCas()` 校验规范化（`^\d{2,7}-\d{2}-\d$`），复配制剂或暂缺 CAS 产品允许为空。
- **`catalogProducts(db)` 与匹配逻辑重构（[domain.js](../domain.js)）：**
  - 目录主键索引由单一 `normalizeCas(product.cas)` 改为优先按稳定标识（CRM `productId` / `id` 或规范化 `code`）建索引，同时为非空 `cas` 维护二级映射表；
  - 无 CAS 的目录产品正常保留在返回列表中，支持按 `name`、`aliases`、`code` 搜索推荐，并在选中后自动带出目录配置的默认 `tax`、`rebate`、`hazard`；
  - 从历史核算（`db.history`）与工厂报价（`db.factories`）自动学习税率、退税率与危险性的兜底逻辑，继续仅对具备合法非空 `cas`（或明确绑定同一 `productId`）的记录生效，避免无 CAS 同名杂项互相串味。

### 3.2 中文限制精准分层（[domain.js](../domain.js) / [ui.js](../ui.js) / [build.mjs](../build.mjs)）
- **现状问题：** `ui.js`（构建入 `client.js`）当前对除 `factory`、`details`、`quality` 外的几乎所有 `text` 字段执行 `hasChinese` 报错拦截，导致中文产品别名、包装、交货期、国内港口及货代名称无法输入。
- **分层规则：**
  1. **放开中文输入：**
     - 产品目录：`name`、`aliases`、`hazard`；
     - 工厂报价：`name`、`purity`、`quality`、`hazard`、`factory`、`details`、`packing`、`delivery`、`port`、`loading`；
     - 货代报价：`agent`、`origin`、`destination`；
     - 同柜明细：`directNote`。
  2. **保留英文/ASCII 约束（保障英文对客 `Quotation` 导出质量）：**
     - `etd` 继续保持 `englishText()`（可打印 ASCII `0x20–0x7E`）校验；
     - 对客报价核算与同柜柜头直接写入英文 `Quotation` 工作表的对客展示字段（对客品名 `product`、对客交货地 `place`），在点击“输出报价单 / 合并输出报价单”生成英文对客单时校验不含中文（或提示切换为标准英文品名），日常内部草稿保存不再误拦采购侧中文字段。
- 修改 `domain.js` 与 `ui.js` 后须执行 `node build.mjs` 重新生成自包含包 `client.js`。

### 3.3 工厂报价 `factories`：小数数量、独立数量单位与币种 `CNY`
- **数量与单位分离：**
  - 原纯整数文本 `quantity` 升级为结构化数值 `quantity`（支持正小数，如 `23.2`）+ 选填受控 `quantityUnit`（`公斤` / `吨` / `桶` / `柜` 等），与计价单位 `unit`（`公斤` / `吨`）解耦保存；
  - `factoryQuantityKg(value, unit, quantityUnit)` 兼容新旧两套输入：显式传入 `quantityUnit` 为 `公斤`/`kg` 或 `吨`/`mt` 时按 `quantityUnit` 折算 kg；未传 `quantityUnit` 的纯数字继续遵循原契约继承计价单位 `unit`；按桶/按柜等无法静态折算重量的单位不强填核算净重 `qty`。
- **币种 ISO 统一（`RMB <-> CNY`）：**
  - 存储层标准枚举统一为 `CNY` / `USD`；
  - `espocrm.js` 适配层与服务端 `Store` 对旧备份文件及界面展示保持双向无损兼容（读取旧备份中的 `'RMB'` 自动归一为 `'CNY'`，算价分支 `'rmb'` 模式名保持不变以确保公式与测试稳定）。
- **关联与保密脱敏：**
  - 新增可选 `productId`（显式绑定目录产品，不再因目录修改 CAS 而被隐式置空）与 `supplierAccountId`（关联具备工厂/供应商身份的 CRM `Account`）；
  - 当当前登录角色无成本/底牌权限（`!status.canCost`）时，服务端 `OutputFilter` 会一并剥离 `supplierAccountId`、`supplierAccountName`、`factory`、`price`、`raw`，前端展示脱敏态且禁止透出供应商名称。

### 3.4 货代报价 `freights`：固定币种口径与货代关联
- **固定币种口径：** 核算引擎 `calculate()` 与 `calculateContainer()` 固定按“国际运费 `sea` = `USD/票`、国内费用 `local` = `CNY(RMB)/票`”运算；**不新增可变币种列**，在界面标签、Schema 描述与导出表头中统一明确标注 `USD` 与 `CNY`。
- **新增关联：** 支持可选 `forwarderAccountId`（关联具备货代身份的 CRM `Account`）；无货代底牌权限时同样由服务端脱敏 `forwarderAccountId`、`forwarderAccountName` 与 `agent`。

### 3.5 核算与同柜：新增 CRM 销售上下文与快照去重
- **新增销售与来源外键（选填，向后兼容纯文本快照）：**
  - 单品核算 `history`（`QwCalculation`）：新增可选 `productId`、`freightQuoteId`、`accountId`、`opportunityId`、`leadId`（第三步追加 `inquiryItemId`）；选定 `opportunityId` 时自动带出所属客户 `accountId`，同时保留保存时刻的 `customer` / `product` 文本快照用于历史报价单还原。
  - 同柜方案 `containers`（`QwContainerPlan`）：新增可选 `accountId`、`opportunityId`、`leadId`；去除服务端 `freightSnapshot` 列与 `allocation.container.freightSource` 的双份冗余存储，统一保留单份受权限过滤的货代快照。
  - 同柜明细 `items`（`QwContainerItem`）：**新增** `productId`、可选 `opportunityId`（支持同客户跨多笔商机拼柜）及第三步可选 `inquiryItemId`；合并 JSON 内 `input.factory` 与 `result.factory` 的重复工厂快照为单份来源快照。
- **CRM 后端事务回填感知：**
  - 当销售在 CRM 将线索（`Lead`）转换为客户与商机时，CRM 服务端会通过 `Store::rebindCrmContext()` 自动将关联核算与同柜方案回填新生成的 `accountId` / `opportunityId`，并递增 `QwDataset.version`；工作台下次增量刷新（`list`）即可自动感知更新后的客户与商机绑定关系。

---

## 4. 第三步联动增强：从询价明细 `CrmInquiryItem` 发起核算（可选增量）

在 CRM 第三步上线 `CrmInquiryItem` 后，工作台可扩展快捷带入能力：
1. 选择目标商机（`Opportunity`）或线索（`Lead`）后，按权限读取其名下的 `CrmInquiryItem` 列表（含未建档新品的 `productNameInput`、已建档 `productId`、`specification`、各阶梯档位的 `quantity` + `quantityUnit` 及目标价）；
2. 选中某条询价明细行可一键填入核算表单（单位为 `kg` 或 `mt` 时自动折算填入净重 `qty`，带入关联 `productId` 默认退税率/增值税率），保存核算时自动记录 `inquiryItemId`、`opportunityId`、`accountId`；
3. 同柜核算添加明细时，支持从同一客户不同商机的 `CrmInquiryItem` 多选拼入同一柜方案，并在各明细行记录各自的 `opportunityId` 与 `inquiryItemId`。

---

## 5. 构建、测试与上线核对清单

1. **单测补充（`domain.test.js` / `espocrm.test.js`）：**
   - 无 CAS 产品的目录建档、按 `code` / `aliases` 检索及默认税率/退税率带出测试；
   - 中文品名/包装/港口允许保存、非 ASCII `etd` 继续拦截测试；
   - `factoryQuantityKg` 对小数、显式 `quantityUnit` 与旧版纯数字继承 `unit` 的兼容换算测试；
   - `adapterVersion = 3` 状态握手拦截 v2 响应、`RMB <-> CNY` 映射、记录级 `preflight`/`publish` 预检测试；
   - 受限角色脱敏后不残留 `supplierAccountId` / `supplierAccountName` / `forwarderAccountName` 断言。
2. **构建检查：**
   - 修改 `domain.js` / `ui.js` / `style.css` 后执行 `node build.mjs` 更新 `client.js`；
   - 执行 `node --check domain.js`、`node --check espocrm.js`、`node --check client.js` 并运行全部测试套件通过。
3. **发布顺序：**
   - 必须在 CRM 第二步维护窗口完成 `rebuild` 与数据迁移的同时发布 `adapterVersion = 3` 插件包，避免客户端停留在 v2 被版本门禁拦截。
