import { fail, type Json } from '../core/security.js';
import { str, obj } from './catalog-base.js';
import { planSchema, subscriptionSchema, schedulingCommands } from '../schedules/schema.js';
import { MAX_SKILL_BUNDLES, SKILL_MAX_FILES } from '../roles/builtin-skills.js';
import { taskEndpoints, taskEndpointDescription } from '../tasks/endpoints.js';
import { BOARD_CONFIG_LIMITS, BUILTIN_BOARD_TABS } from '../public-board/config.js';
import { BOARD_EXTENSION_LIMITS } from '../public-board/extensions.js';
import { BOARD_MANAGEMENT_QUERIES } from '../public-board/management.js';
import {
  CARETAKING_DIMENSION_KEYS,
  CARETAKING_EVIDENCE_KINDS,
  CARETAKING_GOAL_KINDS,
  CARETAKING_GOAL_STATUSES,
  CARETAKING_LINK_OBJECT_TYPES,
  CARETAKING_LINK_SOURCES,
} from '../caretaking/types.js';
import { CARETAKING_MANAGEMENT_QUERIES } from '../caretaking/management.js';

export { str, obj } from './catalog-base.js';
const bool = { type: 'boolean' }, integer = { type: 'integer', minimum: 0 };
const num = { type: 'number', minimum: 0 };
const strings = { type: 'array', items: str, maxItems: 100 };
const envMap = { type: 'object', additionalProperties: true };
const nullableNum = { anyOf: [num, { type: 'null' }] };
const nullableInt = { anyOf: [integer, { type: 'null' }] };
const skillFileSchema = obj({
  path: { type: 'string', minLength: 1, maxLength: 220 },
  content: { type: 'string' },
  encoding: { type: 'string', enum: ['utf8', 'base64'] },
  executable: bool,
}, ['path', 'content']);
const boardExtensionFileSchema = obj({
  path: { type: 'string', minLength: 1, maxLength: 240 },
  content: { type: 'string' },
  encoding: { type: 'string', enum: ['utf8', 'base64'] },
  executable: bool,
}, ['path', 'content']);
const boardExtensionWebhookSchema = obj({
  event: { type: 'string', enum: ['workflow_run', 'release', 'push'] },
  action: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
  workflow: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
  branch: { anyOf: [{ type: 'string', maxLength: 160 }, { type: 'null' }] },
  conclusions: { anyOf: [{ type: 'array', maxItems: 12, items: { type: 'string', maxLength: 32 } }, { type: 'null' }] },
}, ['event']);
const boardExtensionTriggersSchema = obj({
  webhooks: { type: 'array', maxItems: BOARD_EXTENSION_LIMITS.max_webhooks_per_extension, items: boardExtensionWebhookSchema },
  schedule: { anyOf: [obj({ cron: { ...str, maxLength: 120 }, timezone: { anyOf: [{ type: 'string', maxLength: 80 }, { type: 'null' }] } }, ['cron']), { type: 'null' }] },
  cooldown_ms: { type: 'integer', minimum: 0, maximum: BOARD_EXTENSION_LIMITS.max_cooldown_ms },
});
const boardExtensionRuntimeSchema = obj({
  timeout_seconds: { type: 'integer', minimum: BOARD_EXTENSION_LIMITS.min_timeout_seconds, maximum: BOARD_EXTENSION_LIMITS.max_timeout_seconds },
  secret_environment: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
  ssh_target_aliases: { type: 'array', maxItems: BOARD_EXTENSION_LIMITS.max_ssh_targets_per_extension, items: { ...str, maxLength: 64 } },
  github_read: bool,
  checkout_default_branch: bool,
  max_output_bytes: { type: 'integer', minimum: BOARD_EXTENSION_LIMITS.min_max_output_bytes, maximum: BOARD_EXTENSION_LIMITS.max_output_bytes_super_admin },
});
const boardBranchLineSchema = obj({
  key: { ...str, maxLength: 31 },
  ref: { ...str, maxLength: 128 },
  historical_refs: {
    type: 'array',
    maxItems: BOARD_CONFIG_LIMITS.max_historical_refs_per_line,
    items: obj({
      ref: { ...str, maxLength: 128 },
      before: { ...str, maxLength: 40 },
    }, ['ref', 'before']),
  },
}, ['key', 'ref']);
const boardBuiltinTabSchema = obj({
  id: { type: 'string', enum: ['overview', 'issues', 'prs', 'ci'] },
  enabled: bool,
}, ['id', 'enabled']);
const caretakingEvidenceSchema = obj({
  kind: { type: 'string', enum: [...CARETAKING_EVIDENCE_KINDS] },
  ref: { ...str, maxLength: 500 },
  note: { ...str, maxLength: 1000 },
}, ['kind', 'ref', 'note']);
const caretakingPinnedLinkSchema = obj({
  object_type: { type: 'string', enum: [...CARETAKING_LINK_OBJECT_TYPES] },
  object_ref: { ...str, maxLength: 120 },
  object_number: { type: 'integer', minimum: 1 },
  relation_note: { type: 'string', maxLength: 500 },
}, ['object_type']);
const computerArgs = obj({
  cpus: nullableNum,
  memory_mb: nullableInt,
  pids: nullableInt,
  tmp_mb: nullableInt,
  egress: bool,
  packages: strings,
  setup_script: { type: 'string', maxLength: 16384 },
  env: envMap,
  rebuild: bool,
});
const taskContractProperties = { goal: str, scope: strings, criteria: { ...strings, minItems: 1 } };
export const contractSchema = obj({ ...taskContractProperties, endpoint: { ...str, description: taskEndpointDescription } }, ['goal', 'scope', 'criteria', 'endpoint']);
/**
 * The schema a model sees when it creates a task (#1560): the enum states the accepted values, while a stored or revised
 * contract keeps the free string so a legacy endpoint stays revisable and an unknown one still reaches the named
 * `invalid_task_endpoint` refusal instead of a generic schema error.
 */
export const taskCreationContractSchema = obj({ ...taskContractProperties, endpoint: { type: 'string', enum: [...taskEndpoints], description: taskEndpointDescription } }, ['goal', 'scope', 'criteria', 'endpoint']);
export const taskTargetSchema = obj({ type: { type: 'string', enum: ['issue', 'pr', 'branch', 'commit'] }, number: { type: 'integer', minimum: 1 }, ref: { ...str, maxLength: 256 } }, ['type']);
export const targetSchema = obj({ project_id: str, task_id: str }, ['project_id']);
export const commands: Record<string, { capability: string; arguments: Json; description: string }> = {
  'project.update': { capability:'config.write',arguments:obj({model_id:{anyOf:[str,{type:'null'}]},capability_ceiling:{type:'string',enum:['read','comment','issue','develop','merge'],description:'项目能力上限（GitHub 写入档位，每档包含上一档）：read 只读，comment 可评论（评论、检视），issue 可提 Issue（建 Issue、改标题正文和开关、标签、指派、重跑 Actions），develop 可开 PR（改代码开 PR、触发和取消 Actions），merge 可合并（按自动合并策略合并 PR；允许直接写分支时可直接写分支）'},review_enabled:bool,development_enabled:bool,actions_failures_enabled:bool,enabled:bool,base_branch:{type:'string',maxLength:256},review_issues:bool,review_pull_requests:bool,review_pr_updates:bool,review_issue_updates:bool,review_pr_discussion:bool,review_language:{type:'string',enum:['auto','zh','en']},task_concurrency:{anyOf:[integer,{type:'null'}]},command_timeout_seconds:{anyOf:[{type:'integer',minimum:10,maximum:7200},{type:'null'}]},role_concurrency:{type:'object'},delivery_gates:obj({pull_request_qa:{...bool,description:'普通任务开 PR 前是否需要独立 QA 通过（默认 true）'}},['pull_request_qa']),review_label:{type:'string',description:'检视发布后 bot 加的标签；空字符串表示不加'},development_label:{type:'string',description:'人加上它表示要求 bot 开发这个 Issue'},developing_label:{type:'string',description:'bot 开发 Issue 期间加在 Issue 上的标签，开出 PR 或停下时去掉；空字符串表示不加'},needs_human_label:{type:'string',description:'Issue 缺信息、需人工决定或开发受阻未开出 PR 时 bot 加的标签，进入开发或开出 PR 后去掉；空字符串表示不加'},auto_merge_policy:{type:'string',enum:['disallow','non_bot_only','allow_all'],description:'自动合并策略（#1170）：disallow 不自动合并，只有仓库写权限的维护者明确要求合并某条 PR 时才合并（默认）；non_bot_only 不自动合并 bot 开发的 PR，其他 PR 可按仓库规则自动合并；allow_all 包括 bot 自己的 PR 都可按仓库规则自动合并。合并与入队（Merge Queue）同一策略。'},direct_branch_writes:{type:'boolean',description:'允许直接写分支（#1540，默认 false）：项目角色在「可合并」档能否用 github_write 直接写文件、建 Git 对象、改分支引用或 POST /merges；控制面为开 PR 推的 bot/* 分支不算，助手和群永不开放。'}}),description:'更新项目默认模型、能力上限、自动合并策略、是否允许直接写分支、触发开关、检视与开发标签和其他配置；运行中任务保留行为快照。' },
  'manager.update': { capability: 'config.write', arguments: obj({ expected_revision: integer, content: { type: 'string' }, prompt: { type: 'string' }, events: { type: 'object' }, standing_rules: { type: 'array', maxItems: 50, items: { type: 'object' }, description: '常设规则（#815）：例行事件按规则直接派给对应角色，不调用模型；整份替换，空数组表示所有事件都交给 Manager。' } }, []), description: '修改项目 Manager：提示词（项目统一分派与协作规则）、常设规则、哪些事件交给 Manager；只影响之后的分派和新任务。提示词不能授予写入。' },
  'roles.update': { capability:'roles.edit',arguments:obj({expected_revision:integer,enabled:bool,controller:obj({role:str,entries:obj({development:bool,request:bool,review:bool,actions:bool})}),roles:{type:'array',maxItems:32,items:{type:'object'}},skills:{type:'array',maxItems:MAX_SKILL_BUNDLES,items:{type:'object'}},deleted_roles:{type:'array',maxItems:32,items:str},follow_default:{type:'boolean',description:'只与 expected_revision 一起提交 true：把项目自己的角色配置恢复为跟随内置默认（#1068）。'}},['expected_revision']),description:'通过 RoleDefinitionV2 修改组织允许的角色默认设置（角色直接绑定技能库条目 skill_refs: [{ skill_id, version }]，无需维护中间技能包）；保留角色 revision、模型、Skill 和 Pi 配置。角色的 GitHub 写入是 permissions.github_write 一个档位（read/comment/issue/develop/merge，#1540），各资源 github_* 只取 none/read。保存后是项目自己的配置，不再跟随内置默认。' },
  'skill.save': { capability: 'roles.edit', arguments: obj({ slug: str, id: str, expected_version: { type: 'integer', minimum: 1 }, files: { type: 'array', minItems: 1, maxItems: SKILL_MAX_FILES, items: skillFileSchema } }, ['files']), description: '在项目技能库创建（传 slug）或更新（传 id 与 expected_version）控制台标准 SKILL.md Skill；内容变化时生成新的不可变版本，凭据自动脱敏。' },
  'skill.import': { capability: 'roles.edit', arguments: obj({ path: str, slug: str, all: bool, commit: str, source: { type: 'string', enum: ['live', 'cache'] } }), description: '从项目受信任基准分支整目录导入 .agents/skills/<name>/** 到项目技能库（保留同目录 references/、scripts/ 与受控资源，内容变化才出新版本）。' },
  'skill.delete': { capability: 'roles.edit', arguments: obj({ id: str, expected_version: { type: 'integer', minimum: 1 } }, ['id', 'expected_version']), description: '删除未被当前活跃角色配置引用的项目级 Skill（内置 Skill 不可删除）。' },
  'task.create': { capability: 'tasks.write', arguments: obj({ request: str, contract: contractSchema, target: taskTargetSchema, executor_role: str, intent:{type:'string',enum:['report','development','review','test']},
    writes:{type:'array',items:{type:'string',enum:['pull_request','review','github','actions_rerun']},maxItems:4,description:'授予任务的写入：pull_request 开 PR、review 发检视、github 评论标签等、actions_rerun 单次重跑失败运行；不填只能交报告。开发意图或 PR 端点授予 pull_request，检视意图授予 review。'} }, ['request','contract']),
    description: '创建有目标与验收条件的通用任务（可选绑定 PR、Issue、分支或提交检出对象）；执行者按授予的写入调用交付工具（交报告、开 PR、发检视、写 GitHub、单次重跑 Actions），都在项目能力上限和来源权限之内。contract.endpoint 取 report（书面报告）、review（正式检视）或 reviewable_pull_request（改代码并开 PR，开发任务必须用它），intent 与 endpoint 必须一致。' },
  ...Object.fromEntries(['pause','cancel','retry','adopt-config'].map(action => ['task.'+action, { capability: 'tasks.write', arguments: obj({}), description: action==='adopt-config'?'明确采用新配置：先暂停并等待旧 run 结束，创建新配置 revision 并使旧候选和验收失效。':'通过现有 Task 服务执行 '+action+' 并回读。' }])),
  'task.relate': {capability:'tasks.write',arguments:obj({task_id:str,key:str,relationship:{type:'string',enum:['same_problem','related','recurrence']},reason:str,evidence:str},['task_id','key','relationship','reason','evidence']),description:'登记同项目相似/关联/复现任务，保留证据；仅记录关联关系，不挂起任务，不按标题自动合并。'},
  'task.priority': {capability:'tasks.write',arguments:obj({priority:{type:'string',enum:['P0','P1','P2','P3']},reason:str},['priority','reason']),description:'按统一严重性标准调整任务优先级并记录证据与理由；改级进入新级队尾，严格更高优先级可抢占运行中的低优先级任务，被抢占任务保留原排队序号与尝试次数。'},
  'task.instructions': { capability: 'tasks.write', arguments: obj({ instruction: str }, ['instruction']), description: '追加当前任务补充指令，供后续步骤读取，不改目标或旧 run 快照。' },
  'task.contract': { capability: 'tasks.write', arguments: obj({ contract: contractSchema }, ['contract']), description: '显式修改目标、范围或验收条件并增加 contract revision，使旧候选与验收失效。' },
  'knowledge.revise': { capability: 'knowledge.write', arguments: obj({ id: str, path: str, revision: integer, body: str, content: str, reason: str, action: { type: 'string', enum: ['save', 'delete', 'restore'] }, target_revision: { type: 'integer', minimum: 1 } }, ['revision']), description: '按精确 revision 创建、更新、删除或恢复项目知识物理文件（../notes/）；支持传入文件 id 或相对路径 path，写入自动脱敏已登记凭据。' },
  'computer.update_defaults': { capability: 'config.write', arguments: computerArgs, description: '更新全局虚拟电脑默认环境（默认 CPU/内存/进程数、外网开关、预装软件包、非特权初始化脚本、全局容器环境变量），仅超级管理员可用（target.project_id 固定填 "platform"）；工作电脑与管理/群助手电脑统一继承此基准，修改软件包或脚本后自动排队预编译并缓存镜像。' },
  'computer.cancel_build': { capability: 'config.write', arguments: obj({}), description: '手动停止正在排队或构建中的全局默认预编译镜像任务，仅超级管理员可用（target.project_id 固定填 "platform"）；不影响运行中的容器。' },
  'environment.configure': { capability: 'config.write', arguments: computerArgs, description: '配置单个项目的虚拟电脑叠加环境：项目管理员可配置增量 packages、setup_script（非特权安装到 /opt/preinstalled）、rebuild 以及用于构建期/容器兼容的非敏感 env（项目运行时普通变量与密钥应优先使用 project_secrets.add 写入「环境与密钥」）；CPU/内存/进程数/tmp/egress 仅超级管理员可修改。' },
  'environment.cancel_build': { capability: 'config.write', arguments: obj({}), description: '手动停止当前项目正在排队或构建中的预编译镜像任务；项目管理员与超级管理员可用，不影响正在运行的项目电脑。' },
  'environment.lifecycle': { capability: 'config.write', arguments: obj({ action: { type: 'string', enum: ['start', 'stop', 'reset'] } }, ['action']), description: '启停或重置项目电脑（start / stop / reset）；reset 时直接复用已缓存的预编译镜像，不重复运行初始化脚本。' },
  'project_secrets.add': {
    capability: 'config.write',
    arguments: obj({
      environment: { ...str, maxLength: 64 },
      description: { type: 'string', maxLength: 500 },
      variables: {
        type: 'array',
        maxItems: 100,
        items: obj({
          name: { ...str, maxLength: 128 },
          description: { type: 'string', maxLength: 500 },
          is_secret: bool,
          value: { anyOf: [{ type: 'string', maxLength: 65536 }, { type: 'null' }] },
        }, ['name', 'is_secret']),
      },
    }, ['environment', 'variables']),
    description: '为项目新建环境或在已有环境中新增变量（仅项目管理员与超管个人管理助手可用）。支持不填 value（或填 null）只登记名称待人在控制台补填；永不覆盖已填变量，密文值不写入回执或审计。',
  },
  'board.settings.update': {
    capability: 'config.write',
    arguments: obj({
      title_label: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
      stale_days: { type: 'integer', minimum: 1, maximum: 3650 },
      review_sla_days: { type: 'integer', minimum: 1, maximum: 365 },
      pr_idle_days: { type: 'integer', minimum: 1, maximum: 3650 },
      branch_lines: { type: 'array', maxItems: 20, items: boardBranchLineSchema },
      internal_contributors: { anyOf: [{ type: 'array', maxItems: 500, items: { ...str, maxLength: 64 } }, { type: 'null' }] },
      builtin_tabs: { type: 'array', minItems: BUILTIN_BOARD_TABS.length, maxItems: BUILTIN_BOARD_TABS.length, items: boardBuiltinTabSchema },
    }),
    description: '更新项目公开看板的基础配置（副标题、Issue/PR 阈值、多分支线、内部贡献者名单与内置 4 页签显隐顺序）；仅项目管理员与超管个人管理助手可用。',
  },
  'board.extension.save': {
    capability: 'config.write',
    arguments: obj({
      slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
      title: { ...str, maxLength: BOARD_EXTENSION_LIMITS.title_max_length },
      sort_order: { type: 'integer', minimum: 0, maximum: 10000 },
      enabled: bool,
      render_mode: { type: 'string', enum: ['declarative', 'custom_app'] },
      triggers: boardExtensionTriggersSchema,
      runtime: boardExtensionRuntimeSchema,
      entry_command: { ...str, maxLength: BOARD_EXTENSION_LIMITS.entry_command_max_length },
      files: { type: 'array', minItems: 1, maxItems: BOARD_EXTENSION_LIMITS.max_files_per_version, items: boardExtensionFileSchema },
      summary: { anyOf: [{ type: 'string', maxLength: BOARD_EXTENSION_LIMITS.summary_max_length }, { type: 'null' }] },
    }, ['slug']),
    description: '创建或更新项目公开看板扩展页签的配置与采集脚本/静态文件包；代码或入口命令变化时自动生成不可变新版本并执行凭据防泄漏校验（仅个人管理助手可用）。',
  },
  'board.extension.run': {
    capability: 'config.write',
    arguments: obj({
      slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
      mode: { type: 'string', enum: ['dry_run', 'publish'] },
      version: { type: 'integer', minimum: 1 },
      draft: obj({
        entry_command: { ...str, maxLength: BOARD_EXTENSION_LIMITS.entry_command_max_length },
        files: { type: 'array', minItems: 1, maxItems: BOARD_EXTENSION_LIMITS.max_files_per_version, items: boardExtensionFileSchema },
        runtime: boardExtensionRuntimeSchema,
        render_mode: { type: 'string', enum: ['declarative', 'custom_app'] },
      }),
    }, ['slug']),
    description: '在项目电脑隔离工作区确定性执行看板扩展采集（零 LLM Token）：mode=dry_run 试跑返回脱敏日志与协议校验预览且不改线上快照；mode=publish 执行并原子发布上线（仅个人管理助手可用）。',
  },
  'board.extension.rollback': {
    capability: 'config.write',
    arguments: obj({
      slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
      version: { type: 'integer', minimum: 1 },
    }, ['slug', 'version']),
    description: '将项目公开看板扩展页签的生效版本回滚到指定的历史不可变版本（仅个人管理助手可用）。',
  },
  'board.extension.delete': {
    capability: 'config.write',
    arguments: obj({
      slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length },
    }, ['slug']),
    description: '删除项目公开看板扩展页签及其全部版本、运行记录、私有增量状态目录与线上公开数据（仅个人管理助手可用）。',
  },
  'overview.goal_save': {
    capability: 'tasks.write',
    arguments: obj({
      goal_id: { ...str, maxLength: 120 },
      kind: { type: 'string', enum: [...CARETAKING_GOAL_KINDS] },
      title: { ...str, maxLength: 240 },
      description: { type: 'string', maxLength: 8000 },
      criteria: { type: 'array', maxItems: 30, items: { ...str, maxLength: 500 } },
      target_date: { anyOf: [{ ...str, maxLength: 16 }, { type: 'null' }] },
      dimension_key: { anyOf: [{ type: 'string', enum: [...CARETAKING_DIMENSION_KEYS] }, { type: 'null' }] },
      finding_fingerprint: { anyOf: [{ ...str, maxLength: 180 }, { type: 'null' }] },
      source_run_id: { anyOf: [{ ...str, maxLength: 120 }, { type: 'null' }] },
      source_evidence: { type: 'array', maxItems: 30, items: caretakingEvidenceSchema },
      pinned_links: { type: 'array', maxItems: 50, items: caretakingPinnedLinkSchema },
      expected_goal_revision: { type: 'integer', minimum: 1 },
    }),
    description: '在项目「仓库概览」中创建（省略 goal_id）或更新（传 goal_id）内部目标（Roadmap Milestone 或不足项改进目标），支持按 finding_fingerprint 幂等采纳与版本化不可变存储。传 goal_id 更新定义时仅接受 title / description / criteria / target_date / dimension_key / expected_goal_revision；kind、finding_fingerprint、source_run_id、source_evidence 与 pinned_links 仅用于新建目标，关联增删请使用 overview.goal_link。',
  },
  'overview.goal_link': {
    capability: 'tasks.write',
    arguments: obj({
      goal_id: { ...str, maxLength: 120 },
      action: { type: 'string', enum: ['link', 'pin', 'exclude', 'remove'] },
      object_type: { type: 'string', enum: [...CARETAKING_LINK_OBJECT_TYPES] },
      object_ref: { ...str, maxLength: 120 },
      object_number: { type: 'integer', minimum: 1 },
      source: { type: 'string', enum: [...CARETAKING_LINK_SOURCES] },
      object_state: { anyOf: [{ type: 'string', maxLength: 32 }, { type: 'null' }] },
      object_title: { anyOf: [{ type: 'string', maxLength: 300 }, { type: 'null' }] },
      relation_note: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
    }, ['goal_id', 'object_type']),
    description: '为项目内部目标关联、钉选、排除或移除外部 Issue / PR / 任务引用（例如通过 github_write 创建或查重命中 Issue 后立即回链，天然幂等可重试）。',
  },
  'overview.goal_status': {
    capability: 'tasks.write',
    arguments: obj({
      goal_id: { ...str, maxLength: 120 },
      status: { type: 'string', enum: [...CARETAKING_GOAL_STATUSES] },
    }, ['goal_id', 'status']),
    description: '更新项目内部目标的状态（active / paused / achieved / archived），仅更新索引状态不改写目标定义文件。',
  },
  'overview.finding_state': {
    capability: 'tasks.write',
    arguments: obj({
      fingerprint: { ...str, maxLength: 180 },
      state: { type: 'string', enum: ['open', 'dismissed', 'snoozed'] },
      snoozed_until: { anyOf: [{ ...str, maxLength: 40 }, { type: 'null' }] },
      dismiss_reason: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'null' }] },
      primary_ref: { ...str, maxLength: 240 },
      dimension_key: { type: 'string', enum: [...CARETAKING_DIMENSION_KEYS] },
    }, ['fingerprint', 'state']),
    description: '更新仓库健康评估不足项的处理状态（open / dismissed 忽略 / snoozed 暂缓至指定 ISO 时间）。',
  },
  'overview.evaluate_now': {
    capability: 'tasks.write',
    arguments: obj({
      reason: { type: 'string', maxLength: 500 },
      instruction: { type: 'string', maxLength: 4000 },
    }),
    description: '经统一分派链路立即触发一次只读仓库概览与日常看护评估（已有排队/运行中评估时自动去重复用）。',
  },
  ...schedulingCommands,
};
export const schedulingQueries = ['list_schedules','list_subscriptions','list_occurrences','list_notification_deliveries','list_schedule_audit','list_schedule_destinations','preview_schedule','preview_subscription','list_schedule_migrations'];
export const queries = ['list_projects','list_tasks','get_task','get_effective_config','list_skills','get_skill','list_skill_versions','get_usage','list_audit','get_capabilities','search_knowledge','read_knowledge','knowledge_versions','get_computer_defaults','get_environment','list_precompiled_images','list_project_secrets',...BOARD_MANAGEMENT_QUERIES, ...CARETAKING_MANAGEMENT_QUERIES, ...schedulingQueries] as const;
export const querySchema = obj({ operation: { type:'string', enum: queries }, target: obj({ project_id: str, task_id: str }), arguments: obj({ offset: integer, limit: { type:'integer',minimum:1,maximum:100 }, section: { type:'string',enum:['detail','logs','runs','events','roles','source'] }, source: str, query: str, id:str, goal_id: { ...str, maxLength: 120 }, run_id: { ...str, maxLength: 120 }, status: { type:'string', enum: [...CARETAKING_GOAL_STATUSES] }, kind: { type:'string', enum: [...CARETAKING_GOAL_KINDS] }, slug: { ...str, maxLength: BOARD_EXTENSION_LIMITS.slug_max_length }, environment: { ...str, maxLength: 64 }, revision:{type:'integer',minimum:1}, version:{type:'integer',minimum:1}, origin:{type:'string',enum:['builtin','repository','console']}, include_builtin:bool, include_content:bool, include_files:bool, baseline:str, plan: planSchema, subscription: subscriptionSchema, schedule_id: str }) }, ['operation','target','arguments']);
export const commandSchema = obj({ operation: { type:'string',enum:Object.keys(commands) }, target: targetSchema, arguments: { type:'object' }, expected_revision: str,
  idempotency_key: { ...str,maxLength:240 }, source_conversation: { ...str,maxLength:240 }, source_message: { ...str,maxLength:240 } }, ['operation','target','arguments','expected_revision','idempotency_key','source_conversation','source_message']);

/** A small closed-schema validator shared by direct API and model tools; unknown authority fields are rejected. */
export function validate(schema: Json, value: any): void {
  if(schema.anyOf){if(!(schema.anyOf as Json[]).some(s=>{try{validate(s,value);return true;}catch{return false;}}))fail(400,'invalid_management_arguments');return;}
  if(schema.enum&&!(schema.enum as unknown[]).includes(value))fail(400,'invalid_management_arguments');
  switch(schema.type){
    case 'object': {
      if(!value||typeof value!=='object'||Array.isArray(value))fail(400,'invalid_management_arguments');
      const properties=(schema.properties??{}) as Json;
      if((schema.required as string[]??[]).some(k=>!Object.hasOwn(value,k)))fail(400,'invalid_management_arguments');
      // `__proto__` is never a legitimate key. A closed schema also refuses `constructor`/`prototype`, but an open map
      // (additionalProperties !== false, such as the role-id keyed `role_concurrency`) may legally be keyed by either:
      // they are ordinary role names, and refusing them would make such a role impossible to configure.
      const open=schema.additionalProperties!==false;
      for(const [key,v] of Object.entries(value)){if(key==='__proto__'||!open&&['constructor','prototype'].includes(key))fail(400,'unexpected_management_field');if(Object.hasOwn(properties,key))validate(properties[key] as Json,v);else if(!open)fail(400,'unexpected_management_field');}
      break;
    }
    case 'string': if(typeof value!=='string'||value.includes('\0')||value.length<Number(schema.minLength??0)||value.length>Number(schema.maxLength??Number.MAX_SAFE_INTEGER))fail(400,'invalid_management_arguments');break;
    case 'integer': if(!Number.isSafeInteger(value)||value<Number(schema.minimum??0)||value>Number(schema.maximum??Number.MAX_SAFE_INTEGER))fail(400,'invalid_management_arguments');break;
    case 'number': if(typeof value!=='number'||!Number.isFinite(value)||value<Number(schema.minimum??-Infinity)||value>Number(schema.maximum??Infinity))fail(400,'invalid_management_arguments');break;
    case 'boolean': if(typeof value!=='boolean')fail(400,'invalid_management_arguments');break;
    case 'null': if(value!==null)fail(400,'invalid_management_arguments');break;
    case 'array': if(!Array.isArray(value)||value.length<Number(schema.minItems??0)||value.length>Number(schema.maxItems??100))fail(400,'invalid_management_arguments');else for(const item of value)validate(schema.items as Json,item);break;
  }
}
const toolCommandSchema={...obj({operation:(commandSchema.properties as Json).operation,target:targetSchema,arguments:{type:'object'},expected_revision:str},['operation','target','arguments','expected_revision']),anyOf:Object.entries(commands).map(([operation,entry])=>obj({operation:{type:'string',enum:[operation]},target:targetSchema,arguments:entry.arguments,expected_revision:str},['operation','target','arguments','expected_revision']))};
export const managementTools = [
  { type:'function',function:{name:'management_query',description:'Read scoped persisted management facts. Never invent status, logs, costs or configuration. list_schedule_destinations gives each Feishu chat its chat_id and name (the group name, or the Feishu name of the person in a private chat; null when none is known yet). Chat names and chat_ids are not secrets: show them as returned, never shorten or mask them, and refer to chats by name. When a name is null, say it is not known yet instead of guessing one.',parameters:querySchema} },
  { type:'function',function:{name:'management_command',description:'Execute an authorized business command. Read its current revision first. Authorized commands execute directly without an approval step. A management_revision_conflict refusal means the configuration changed after your read; its detail.current_revision is the current revision: check that your command still fits the current configuration, then retry once with that revision.',parameters:toolCommandSchema} },
];
