const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const ts = require(
  require.resolve('typescript', { paths: [path.join(root, 'apps/web')] }),
);

function loadTs(relativePath) {
  const ctx = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(path.join(root, relativePath), 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    }).outputText,
    ctx,
  );
  return ctx.exports;
}

const { activeRecoveredTasks, taskText, taskNextStep } = loadTs(
  'apps/web/src/utils/xiaohongshu-subscription.ts',
);

test('metadata collection mode shows pure metadata copy without claiming content download', () => {
  const listing = {
    kind: 'list',
    state: 'running',
    total: 30,
    completed: 0,
    skipped: 0,
    failed: 0,
    remaining: 30,
    collectDetails: true,
    collectionStage: 'listing',
    collectionMode: 'metadata',
  };
  assert.match(taskText(listing), /同步列表/);
  assert.doesNotMatch(taskText(listing), /下载内容/);

  const details = {
    ...listing,
    collectionStage: 'details',
    completed: 12,
    remaining: 18,
  };
  assert.match(taskText(details), /同步互动数据/);
  assert.match(taskText(details), /12\/30/);
  assert.doesNotMatch(taskText(details), /下载内容/);
  assert.match(taskNextStep(details), /不下载正文和媒体/);
  assert.match(taskNextStep(details), /可随时切换其他博主/);

  const download = {
    kind: 'download',
    state: 'running',
    total: 5,
    completed: 2,
    skipped: 0,
    failed: 0,
    remaining: 3,
  };
  assert.match(taskText(download), /下载所选笔记/);
});

test('activeRecoveredTasks keeps multiple concurrent active creator tasks', () => {
  const tasks = [
    {
      taskId: 't1',
      creatorId: 'c1',
      kind: 'list',
      state: 'running',
      total: 10,
      completed: 2,
      skipped: 0,
      failed: 0,
      remaining: 8,
      message: '',
    },
    {
      taskId: 't2',
      creatorId: 'c2',
      kind: 'download',
      state: 'queued',
      total: 3,
      completed: 0,
      skipped: 0,
      failed: 0,
      remaining: 3,
      message: '',
    },
    {
      taskId: 't3',
      creatorId: 'c3',
      kind: 'list',
      state: 'completed',
      total: 5,
      completed: 5,
      skipped: 0,
      failed: 0,
      remaining: 0,
      message: '',
    },
  ];
  assert.deepEqual(
    activeRecoveredTasks(tasks).map((item) => item.taskId),
    ['t1', 't2'],
  );
});

test('trpc client routes XHS read queries over unbatched httpLink', () => {
  const source = fs.readFileSync(
    path.join(root, 'apps/web/src/provider/trpc.tsx'),
    'utf8',
  );
  for (const pathName of [
    'xiaohongshu.list',
    'xiaohongshu.notes',
    'xiaohongshu.groups',
    'xiaohongshu.engagement',
    'xiaohongshu.task',
    'xiaohongshu.recentTasks',
    'xiaohongshu.capability',
  ]) {
    assert.ok(source.includes(`'${pathName}'`), `missing unbatched route: ${pathName}`);
  }
});

test('xiaohongshu page does not block browsing, switching, or sorting during background tasks', () => {
  const page = fs.readFileSync(
    path.join(root, 'apps/web/src/pages/feeds/xiaohongshu.tsx'),
    'utf8',
  );

  assert.doesNotMatch(page, /\bsetBusy\b/);
  assert.doesNotMatch(page, /\bdisabled=\{busy\}/);
  assert.doesNotMatch(page, /\bisDisabled=\{busy\}/);

  const selectCreatorBlock = page.slice(
    page.indexOf('const selectCreator ='),
    page.indexOf('const handleSearch ='),
  );
  assert.doesNotMatch(selectCreatorBlock, /active\.current/);

  const creatorListStart = page.indexOf('aria-pressed={creatorId === creator.id}');
  assert.ok(creatorListStart > 0);
  const creatorButtonSnippet = page.slice(
    creatorListStart - 200,
    creatorListStart + 120,
  );
  assert.doesNotMatch(creatorButtonSnippet, /\bdisabled\b/);

  assert.match(page, /mode:\s*'metadata'/);
  assert.match(page, /保存位置：\{displayedTaskEntry\.targetDirectory\}/);
  assert.match(page, /查看该博主/);
  assert.match(page, /点击「开始导出」确认后，才会下载所选笔记正文与媒体并保存到上述目录/);
});
