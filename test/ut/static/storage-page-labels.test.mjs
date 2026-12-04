import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #799: a project administrator opens #/settings/storage, so the page has to name it 存储 and speak plainly: the
// category bar is not "全局设置", the two tables name what they count, and the original terms stay in the th title.
const scripts = ['static/app.js', 'static/views.js', 'static/costs.js', 'static/project.js', 'static/settings.js', 'static/onboarding.js'];
const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
const byTag = (node, tag) => node.children.flatMap(child => [...(child.tagName === tag.toUpperCase() ? [child] : []), ...byTag(child, tag)]);
const pageFor = (role, extra = []) => {
  const page = loadConsole([...scripts, ...extra], (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, { refreshed_at: '2026-11-15T08:00:00.000Z', alerts: [], projects: [{ repository_id: '101', name: 'fixture/project-101',
      files: { count: 1, bytes: 10 }, records: {}, blobs: { count: 0, bytes: 0 }, open: { count: 0, bytes: 0 }, manager: null,
      computer: { total_bytes: 100, complete: true, scanned_at: '2026-11-15T08:00:00.000Z' } }] }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  page.run(`me = { role: '${role}', repositories: ['101'], csrf_token: 'csrf' }; location.hash = '#/settings/storage'; tab = 'settings';`);
  return page;
};

test('the storage page speaks plainly without its old jargon in the headers', async () => {
  const page = pageFor('project_admin');
  await page.run('renderSettings(renderVersion)');
  const panel = page.$('settings-panel'), shown = textOf(panel);
  // The intro says what is counted and how often, not how the snapshot is implemented.
  assert.match(shown, /这里统计/, 'the opening note says what this page counts');
  assert.match(shown, /每 5 分钟更新一次/, 'and how often it updates');
  assert.doesNotMatch(shown, /轨迹文件按运行保存模型请求/, 'the implementation paragraph is gone');
  // Headers are words a project administrator can read; the old term is still there for anyone who knows it.
  const headers = byTag(panel, 'th');
  const caption = text => headers.find(header => header.textContent === text);
  for (const [text, term] of [['文件块', 'blob'], ['管理过程记录', 'manager 轨迹'], ['运行日志', 'runner journal'], ['Git 仓库缓存', 'git 存储'], ['工作目录缓存', 'HOME 缓存']]) {
    const header = caption(text);
    assert.ok(header, `a ${text} column header exists`);
    assert.equal(header.getAttribute('title'), term, `${text} keeps the original term in its title`);
  }
  for (const term of ['blob', 'manager 轨迹', 'runner journal', 'git 存储', 'HOME 缓存']) assert.ok(!headers.some(header => header.textContent === term), `no header is just ${term}`);
  // A project administrator has no "全局设置" category bar.
  const nav = byTag(panel, 'nav')[0];
  assert.equal(nav.getAttribute('aria-label'), '设置类别', 'the category bar is not called 全局设置 for a project administrator');
});

// #1369: in the full console 存储 is one of a project administrator's 个人设置 pages, so the settings page draws no
// category bar of its own; the shell shows the 个人设置 bar with 存储 chosen.
test('a project administrator reads 存储 with the 个人设置 categories, not a settings bar of its own', async () => {
  const page = pageFor('project_admin', ['static/channel-console.js']);
  await page.run('renderSettings(renderVersion)');
  assert.deepEqual(byTag(page.$('settings-panel'), 'nav'), [], 'the settings page draws no category bar for a project administrator');
  assert.equal(page.run('storageInPersonalSettings()'), true);
  const personal = page.run('personalSettingsNav()');
  assert.equal(personal.getAttribute('aria-label'), '个人设置类别');
  const links = byTag(personal, 'a');
  assert.equal(links.at(-1).textContent, '存储');
  assert.equal(links.at(-1).getAttribute('aria-current'), 'page');
  // A super administrator keeps 存储 under 全局设置, with the platform bar.
  const platform = pageFor('super_admin', ['static/channel-console.js']);
  await platform.run('renderSettings(renderVersion)');
  assert.equal(platform.run('storageInPersonalSettings()'), false);
  assert.equal(byTag(platform.$('settings-panel'), 'nav')[0].getAttribute('aria-label'), '全局设置类别');
});

test('a super administrator still sees the platform category bar, and the storage category keeps its own name', async () => {
  const page = pageFor('super_admin');
  await page.run('renderSettings(renderVersion)');
  const panel = page.$('settings-panel');
  assert.equal(byTag(panel, 'nav')[0].getAttribute('aria-label'), '全局设置类别', 'the platform category bar keeps its name');
  // The same plain headers apply to both roles.
  assert.ok(byTag(panel, 'th').some(header => header.textContent === '文件块'));
  // The super admin host breakdown table includes the dedicated channel-resources, channel-cards and webhook-bodies directory rows.
  const pageWithHost = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-11-15T08:00:00.000Z', alerts: [], projects: [],
      host: { known: { control_database: 1024, control_trajectories: 2048, git_cache: 0, public_boards: 0, browser_evidence: 0, channel_resources: 4096, channel_cards: 2048, caretaking: 1024, sync_blobs: 512, webhook_bodies: 8192 }, unmeasured: [] },
    }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  pageWithHost.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage';");
  await pageWithHost.run('renderSettings(renderVersion)');
  assert.match(textOf(pageWithHost.$('settings-panel')), /飞书附件存储 channel-resources/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /飞书交互卡片 channel-cards/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /仓库概览与看护 caretaking/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /文件同步对象缓存 sync-blobs/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /Webhook 正文 webhook-bodies/);
});

test('#1268 storage page shows unfinished tasks holding workspace directories', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-11-15T08:00:00.000Z',
      alerts: [],
      projects: [{
        repository_id: '101',
        name: 'fixture/project-101',
        files: { count: 1, bytes: 10 },
        records: {},
        blobs: { count: 0, bytes: 0 },
        open: { count: 0, bytes: 0 },
        manager: null,
        computer: { total_bytes: 100, complete: true, scanned_at: '2026-11-15T08:00:00.000Z' },
        unfinished_workspaces: [
          { task_id: '179251c2abcd1234', kind: 'development.issue', status: 'retry_wait', object_number: 42, attempt: 9, directories: 14, active: 2, releasable: 12, bytes: 10 * 1024 * 1024 },
        ],
      }],
    }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  page.run("me = { role: 'project_admin', repositories: ['101'], csrf_token: 'csrf' }; location.hash = '#/settings/storage';");
  await page.run('renderSettings(renderVersion)');
  const panel = page.$('settings-panel'), shown = textOf(panel);
  assert.match(shown, /未结束任务持有的工作区目录/);
  assert.match(shown, /179251c2/);
  assert.match(shown, /14 个（2 个在用，12 个待清理）/);
  const links = byTag(panel, 'a').map(a => a.getAttribute('href'));
  assert.ok(links.includes('#/tasks/179251c2abcd1234'), 'task link points to task detail page');
});

test('#1402 storage page renders hourly stall and slow-SQL diagnostics for super admin and distinguishes empty vs unattached', async () => {
  // 1. Populated hourly stall + main/worker slow SQL view.
  const populated = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-12-02T03:00:00.000Z',
      alerts: [],
      projects: [],
      runtime: {
        sampled_at: '2026-12-02T03:05:00.000Z',
        worker_pool: {
          enabled: true, mode: 'worker_pool', pool_size: 2, spawned_workers: 2,
          active_jobs: 0, queued_jobs: 0, completed_jobs: 18, failed_jobs: 0, restarts: 0,
          last_optimize_at: '2026-12-02T02:15:00.000Z',
        },
        stalls: {
          window_hours: 24, stall_threshold_ms: 2000, slow_request_threshold_ms: 5000,
          totals: { stall_count: 2, blocked_ms: 5500, blocked_seconds: 5.5, max_ms: 3500, p95_ms: 3500, slow_request_count: 1 },
          hours: [{ hour: '2026-12-02T02:00:00.000Z', stall_count: 2, blocked_ms: 5500, blocked_seconds: 5.5, max_ms: 3500, p95_ms: 3500, slow_request_count: 1 }],
        },
        slow_sql: {
          window_hours: 24, threshold_ms: 100,
          totals: {
            main: { count: 1, total_ms: 180, max_ms: 180, p95_ms: 180 },
            worker: { count: 3, total_ms: 920, max_ms: 420, p95_ms: 420 },
          },
          hours: [{
            hour: '2026-12-02T02:00:00.000Z',
            main: { count: 1, total_ms: 180, max_ms: 180, p95_ms: 180 },
            worker: { count: 3, total_ms: 920, max_ms: 420, p95_ms: 420 },
            top_statements: [],
          }],
          top_statements: [
            { fingerprint: 'SELECT sum(cost) FROM model_requests WHERE repository_id=?', source: 'worker', op: 'all', count: 3, total_ms: 920, max_ms: 420, p95_ms: 420 },
            { fingerprint: 'SELECT * FROM tasks WHERE id=?', source: 'main', op: 'get', count: 1, total_ms: 180, max_ms: 180, p95_ms: 180 },
          ],
        },
      },
    }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  populated.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage';");
  await populated.run('renderSettings(renderVersion)');
  const panel = populated.$('settings-panel'), shown = textOf(panel);
  assert.match(shown, /运行阻塞与慢查询/);
  assert.match(shown, /已启用（容量 2，已启动 2，在途 0，排队 0，已完成 18 次）/);
  assert.match(shown, /2 次，累计 5\.5 秒/);
  assert.match(shown, /按小时汇总（最近 24 小时）/);
  assert.match(shown, /慢 SQL 语句 Top 10（按累计耗时）/);
  assert.match(shown, /只读 Worker/);
  assert.match(shown, /主线程/);
  assert.match(shown, /SELECT sum\(cost\) FROM model_requests WHERE repository_id=\?/);

  // 2. Empty state with unattached stall monitor distinguishes '未接入监控' from 0.
  const quiet = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-12-02T03:00:00.000Z',
      alerts: [],
      projects: [],
      runtime: {
        sampled_at: '2026-12-02T03:05:00.000Z',
        worker_pool: { enabled: false, mode: 'main_thread_fallback', pool_size: 0, spawned_workers: 0, active_jobs: 0, queued_jobs: 0, completed_jobs: 0, failed_jobs: 0, restarts: 0, last_optimize_at: null },
        stalls: null,
        slow_sql: { window_hours: 24, threshold_ms: 100, totals: { main: { count: 0, total_ms: 0, max_ms: 0, p95_ms: 0 }, worker: { count: 0, total_ms: 0, max_ms: 0, p95_ms: 0 } }, hours: [], top_statements: [] },
      },
    }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  quiet.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage';");
  await quiet.run('renderSettings(renderVersion)');
  const quietText = textOf(quiet.$('settings-panel'));
  assert.match(quietText, /主线程回退/);
  assert.match(quietText, /未接入监控/);
  assert.match(quietText, /最近 24 小时内未记录事件循环阻塞或慢 SQL/);

  // 3. Project admin view without runtime omits the runtime card.
  const projectPage = pageFor('project_admin');
  await projectPage.run('renderSettings(renderVersion)');
  assert.doesNotMatch(textOf(projectPage.$('settings-panel')), /运行阻塞与慢查询/);
});
