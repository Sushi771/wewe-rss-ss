const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require(
  require.resolve('typescript', { paths: [path.resolve('apps/web')] }),
);
const output = ts.transpileModule(
  fs.readFileSync('apps/web/src/utils/xiaohongshu-refresh.ts', 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } },
).outputText;
const moduleObject = { exports: {} };
new Function('exports', 'module', output)(moduleObject.exports, moduleObject);
const { refreshCreatorBatch } = moduleObject.exports;
test('an archived batch clears its matching client identity without advancing or creating work', async () => {
  const { parsePersistentCreatorBatch, inspectPersistentBatch } =
    moduleObject.exports;
  const id = '11111111-1111-4111-8111-111111111111';
  let saved = id,
    activeReads = 0;
  const storage = {
    getItem: () => saved,
    removeItem: () => {
      saved = null;
    },
    setItem: () => assert.fail('unexpected write'),
  };
  const parsed = parsePersistentCreatorBatch({
    id,
    state: 'running',
    archived: true,
    items: [],
  });
  assert.equal(
    await inspectPersistentBatch(
      storage,
      async () => parsed,
      async () => {
        activeReads++;
        return null;
      },
    ),
    null,
  );
  assert.equal(saved, null);
  assert.equal(activeReads, 0);
  assert.throws(() =>
    parsePersistentCreatorBatch({
      id,
      state: 'running',
      archived: 'true',
      items: [],
    }),
  );
  const mismatch = parsePersistentCreatorBatch({
    ...parsed,
    id: '22222222-2222-4222-8222-222222222222',
  });
  saved = id;
  await assert.rejects(
    inspectPersistentBatch(
      storage,
      async () => mismatch,
      async () => null,
    ),
    /identity mismatch/,
  );
  assert.equal(saved, id);
});
test('persistent batch accepts unreserved null IDs and rejects missing reserved IDs', () => {
  const { parsePersistentCreatorBatch } = moduleObject.exports;
  const batch = {
    id: 'batch',
    state: 'running',
    items: [
      {
        position: 0,
        creatorId: 'a',
        operationId: null,
        state: 'queued',
        outcome: null,
      },
      {
        position: 1,
        creatorId: 'b',
        operationId: null,
        state: 'cancelled',
        outcome: null,
      },
    ],
  };
  assert.deepEqual(parsePersistentCreatorBatch(batch), batch);
  for (const state of ['reserved', 'complete', 'partial'])
    assert.throws(() =>
      parsePersistentCreatorBatch({
        ...batch,
        items: [{ ...batch.items[0], state }],
      }),
    );
  assert.throws(() =>
    parsePersistentCreatorBatch({
      ...batch,
      items: [{ ...batch.items[0], operationId: '' }],
    }),
  );
});
test('complete batch and empty batch account for all requested creators', async () => {
  assert.deepEqual(
    await refreshCreatorBatch(['a', 'b'], async () => 'complete'),
    { completed: 2, partial: 0, failedNotes: 0, remaining: 0 },
  );
  assert.deepEqual(
    await refreshCreatorBatch([], async () => {
      throw Error('unused');
    }),
    { completed: 0, partial: 0, failedNotes: 0, remaining: 0 },
  );
});
test('partial result stops subsequent requests and retains complete count', async () => {
  const calls = [];
  const result = await refreshCreatorBatch(['a', 'b', 'c'], async (id) => {
    calls.push(id);
    return id === 'a' ? 'complete' : 'partial';
  });
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(result, {
    completed: 1,
    partial: 0,
    failedNotes: 0,
    remaining: 1,
    failedId: 'b',
  });
});
test('request error reports failed creator and remaining count', async () => {
  const calls = [];
  const result = await refreshCreatorBatch(['a', 'b'], async (id) => {
    calls.push(id);
    throw Error('source unavailable');
  });
  assert.deepEqual(calls, ['a']);
  assert.deepEqual(result, {
    completed: 0,
    partial: 0,
    failedNotes: 0,
    remaining: 1,
    failedId: 'a',
    error: 'source unavailable',
  });
});

test('verified isolated article failures count partial creators and failed notes while continuing', async () => {
  const calls = [];
  const result = await refreshCreatorBatch(['a', 'b', 'c', 'd'], async (id) => {
    calls.push(id);
    if (id === 'b')
      return { status: 'partial', failureScope: 'article', failedCount: 2 };
    if (id === 'c')
      return { status: 'partial', failureScope: 'article', failedCount: 3 };
    return { status: 'complete' };
  });
  assert.deepEqual(calls, ['a', 'b', 'c', 'd']);
  assert.deepEqual(result, {
    completed: 2,
    partial: 2,
    failedNotes: 5,
    remaining: 0,
  });
});

test('unverified partial scope or invalid failed-note count stops without inflating totals', async () => {
  for (const partial of [
    { status: 'partial', failedCount: 2 },
    { status: 'partial', failureScope: 'source', failedCount: 2 },
    { status: 'partial', failureScope: 'article', failedCount: 0 },
    { status: 'partial', failureScope: 'article', failedCount: -1 },
    { status: 'partial', failureScope: 'article', failedCount: 1.5 },
  ]) {
    const calls = [];
    const result = await refreshCreatorBatch(['a', 'b', 'c'], async (id) => {
      calls.push(id);
      return id === 'a'
        ? { status: 'partial', failureScope: 'article', failedCount: 4 }
        : partial;
    });
    assert.deepEqual(calls, ['a', 'b']);
    assert.deepEqual(result, {
      completed: 0,
      partial: 1,
      failedNotes: 4,
      remaining: 1,
      failedId: 'b',
    });
  }
});

function downloadFixture() {
  const state = [],
    effects = [];
  let index = 0,
    retry = false;
  const element = (type, props) => ({ type, props: props || {} });
  const react = {
    useState(value) {
      const i = index++;
      if (!(i in state)) state[i] = value;
      return [
        state[i],
        (next) => {
          state[i] = typeof next === 'function' ? next(state[i]) : next;
        },
      ];
    },
    useRef(value) {
      const i = index++;
      if (!(i in state)) state[i] = { current: value };
      return state[i];
    },
    useCallback: (fn) => fn,
    useEffect: (fn) => {
      effects.push(fn);
    },
  };
  const compiled = ts.transpileModule(
    fs.readFileSync(
      'apps/web/src/pages/tools/xiaohongshu-download.tsx',
      'utf8',
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  const mod = { exports: {} };
  const fetchMock = async (endpoint) => {
    if (!retry) throw Error('local service unavailable');
    return {
      ok: true,
      json: async () =>
        endpoint.endsWith('/settings?target=xiaohongshu')
          ? { directory: 'fixture-only', askEveryTime: false }
          : { available: false, message: '来源尚未配置' },
    };
  };
  const localApiMod = { exports: {} };
  const localApiCompiled = ts.transpileModule(
    fs.readFileSync('apps/web/src/utils/local-download-api.ts', 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText;
  new Function('require', 'exports', 'module', 'fetch', localApiCompiled)(
    (name) =>
      name === './auth'
        ? { getAuthCode: () => '' }
        : name === './env'
          ? { serverOriginUrl: '' }
          : {},
    localApiMod.exports,
    localApiMod,
    fetchMock,
  );
  const requireMock = (name) =>
    name === 'react'
      ? react
      : name === 'react/jsx-runtime'
        ? { jsx: element, jsxs: element }
        : name === '@nextui-org/react'
          ? { Button: 'Button', Input: 'Input', Checkbox: 'Checkbox' }
          : name === '@web/utils/local-download-api'
            ? localApiMod.exports
            : name === '@web/utils/auth'
              ? { getAuthCode: () => '' }
              : name === '@web/utils/env'
                ? { serverOriginUrl: '' }
                : name === 'sonner'
                  ? { toast: { error() {} } }
                  : {};
  new Function('require', 'exports', 'module', 'fetch', compiled)(
    requireMock,
    mod.exports,
    mod,
    fetchMock,
  );
  const render = () => {
    index = 0;
    return mod.exports.default();
  };
  const all = (node) =>
    node == null
      ? []
      : Array.isArray(node)
        ? node.flatMap(all)
        : typeof node === 'object'
          ? [node, ...all(node.props?.children)]
          : [node];
  return {
    render,
    all,
    start: () => effects[0](),
    enableRetry: () => {
      retry = true;
    },
  };
}
test('download initial failure ends loading text and offers a working local retry', async () => {
  const fixture = downloadFixture();
  fixture.render();
  fixture.start();
  await new Promise((resolve) => setImmediate(resolve));
  let nodes = fixture.all(fixture.render());
  assert.ok(nodes.includes('设置读取失败，请重新读取。'));
  assert.ok(nodes.includes('保存设置读取失败，请重新读取。'));
  assert.ok(!nodes.includes('正在读取保存设置…'));
  const retry = nodes.find(
    (node) =>
      node.type === 'Button' && node.props.children === '重新读取下载设置',
  );
  assert.ok(retry && !retry.props.isDisabled);
  fixture.enableRetry();
  retry.props.onPress();
  await new Promise((resolve) => setImmediate(resolve));
  nodes = fixture.all(fixture.render());
  assert.ok(nodes.includes('暂不可下载'));
  assert.ok(nodes.includes('fixture-only'));
  assert.ok(!nodes.includes('保存设置读取失败，请重新读取。'));
});

test('reservedBatchItem identifies running reserved task and forgetTerminalBatch accepts cancelled batches', () => {
  const { reservedBatchItem, forgetTerminalBatch } = moduleObject.exports;
  const id = '33333333-3333-4333-8333-333333333333';
  const runningBatch = {
    id,
    state: 'running',
    items: [
      {
        position: 0,
        creatorId: 'c1',
        operationId: 'task-1',
        state: 'reserved',
        outcome: null,
      },
      {
        position: 1,
        creatorId: 'c2',
        operationId: null,
        state: 'queued',
        outcome: null,
      },
    ],
  };
  assert.deepEqual(reservedBatchItem(runningBatch), {
    batchId: id,
    position: 0,
    creatorId: 'c1',
    operationId: 'task-1',
  });
  assert.equal(reservedBatchItem({ ...runningBatch, state: 'paused' }), null);

  let saved = id;
  const storage = {
    getItem: () => saved,
    removeItem: () => {
      saved = null;
    },
    setItem: () => {},
  };
  forgetTerminalBatch(storage, { id, state: 'cancelled', items: [] });
  assert.equal(saved, null);

  let removeCalls = 0;
  const clearedStorage = {
    getItem: () => null,
    removeItem: () => {
      removeCalls++;
    },
    setItem: () => {},
  };
  forgetTerminalBatch(clearedStorage, { id, state: 'complete', items: [] });
  assert.equal(removeCalls, 0);

  const otherId = '44444444-4444-4444-8444-444444444444';
  const mismatchStorage = {
    getItem: () => otherId,
    removeItem: () => {
      removeCalls++;
    },
    setItem: () => {},
  };
  assert.throws(
    () =>
      forgetTerminalBatch(mismatchStorage, {
        id,
        state: 'complete',
        items: [],
      }),
    /无法清除批次身份/,
  );
  assert.equal(removeCalls, 0);
});

test('batch progress helpers format active page, creator statuses and smooth progress', () => {
  const {
    batchCompletedCount,
    batchProgressValue,
    formatBatchActiveStep,
    formatBatchItemStatus,
    formatBatchToolbarHint,
  } = moduleObject.exports;

  const batch = {
    id: '44444444-4444-4444-8444-444444444444',
    state: 'running',
    items: [
      {
        position: 0,
        creatorId: 'c1',
        operationId: 't1',
        state: 'complete',
        outcome: { status: 'complete', added: 0 },
      },
      {
        position: 1,
        creatorId: 'c2',
        operationId: 't2',
        state: 'reserved',
        outcome: null,
      },
      {
        position: 2,
        creatorId: 'c3',
        operationId: null,
        state: 'queued',
        outcome: null,
      },
      {
        position: 3,
        creatorId: 'c4',
        operationId: null,
        state: 'cancelled',
        outcome: null,
      },
    ],
  };

  assert.equal(batchCompletedCount(batch), 1);

  const queuedTask = {
    state: 'queued',
    total: 0,
    completed: 0,
    skipped: 0,
    failed: 0,
    pagesScanned: 0,
  };
  assert.equal(batchProgressValue(batch, queuedTask), 1.1);
  assert.equal(formatBatchActiveStep(queuedTask), '准备开始…');
  assert.equal(formatBatchToolbarHint('博主二', queuedTask), '博主二（同步资料中）');

  const profileSyncTask = { ...queuedTask, state: 'running', pagesScanned: 0 };
  assert.equal(batchProgressValue(batch, profileSyncTask), 1.2);
  assert.equal(
    formatBatchActiveStep(profileSyncTask),
    '正在同步博主资料与第 1 页…',
  );

  const scanningTask = {
    state: 'running',
    total: 60,
    completed: 3,
    skipped: 57,
    failed: 0,
    pagesScanned: 2,
  };
  assert.ok(Math.abs(batchProgressValue(batch, scanningTask) - 1.6) < 1e-9);
  assert.equal(
    formatBatchActiveStep(scanningTask),
    '已扫描第 2 页（共 60 篇，新增 3 篇，已收录 57 篇）',
  );
  assert.equal(
    formatBatchToolbarHint('博主二', scanningTask),
    '博主二（第 2 页 · 新增 3）',
  );

  assert.equal(
    formatBatchItemStatus(batch.items[0]),
    '已完成（已是最新，无新增）',
  );
  assert.equal(
    formatBatchItemStatus({
      ...batch.items[0],
      outcome: { status: 'complete', added: 5 },
    }),
    '已完成（新增 5 篇）',
  );
  assert.equal(
    formatBatchItemStatus(batch.items[1], scanningTask),
    '已扫描第 2 页（共 60 篇，新增 3 篇，已收录 57 篇）',
  );
  assert.equal(formatBatchItemStatus(batch.items[2]), '排队中');
  assert.equal(formatBatchItemStatus(batch.items[3]), '已取消');
  assert.equal(
    batchProgressValue({ ...batch, state: 'paused' }, scanningTask),
    1,
  );

  const detailsTask = {
    state: 'running',
    collectionStage: 'details',
    collectionMode: 'metadata',
    total: 20,
    completed: 10,
    skipped: 0,
    failed: 0,
    pagesScanned: 2,
  };
  assert.ok(Math.abs(batchProgressValue(batch, detailsTask) - 1.575) < 1e-9);
  assert.equal(
    formatBatchActiveStep(detailsTask),
    '正在同步发布时间与互动数据 10/20 篇',
  );
  assert.equal(
    formatBatchToolbarHint('博主二', detailsTask),
    '博主二（数据 10/20）',
  );
  assert.equal(
    formatBatchItemStatus({
      ...batch.items[0],
      outcome: { status: 'complete', added: 2, message: '新增 2 篇，补齐 5 篇数据' },
    }),
    '已完成（新增 2 篇，补齐 5 篇数据）',
  );
  assert.equal(
    formatBatchItemStatus({
      position: 0,
      creatorId: 'creator-1',
      operationId: 'op-partial',
      state: 'partial',
      outcome: {
        status: 'partial',
        added: 0,
        failureScope: 'article',
        failedCount: 2,
      },
    }),
    '部分完成（失败 2 篇）',
  );
  assert.equal(
    formatBatchItemStatus(batch.items[1], null, 'paused'),
    '已暂停',
  );
  assert.equal(
    formatBatchItemStatus({
      position: 1,
      creatorId: 'creator-2',
      operationId: 'op-partial-msg',
      state: 'partial',
      outcome: {
        status: 'partial',
        added: 0,
        message: '补齐 12 篇数据，1 篇失败',
        failureScope: 'article',
        failedCount: 1,
      },
    }),
    '部分完成（补齐 12 篇数据，1 篇失败）',
  );
});

test('advancePersistentBatch resumes a paused batch by advancing once before continuing or stopping', async () => {
  const { advancePersistentBatch, parsePersistentCreatorBatch } =
    moduleObject.exports;
  const pausedBatch = parsePersistentCreatorBatch({
    id: '55555555-5555-4555-8555-555555555555',
    state: 'paused',
    pauseDetail: {
      code: 'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED',
      message: '小红书暂时限制访问（HTTP 461），风控冷却剩余约 2 分钟',
      retryAfterMs: 120000,
      canResume: false,
    },
    items: [
      {
        position: 0,
        creatorId: 'c1',
        operationId: 't1',
        state: 'reserved',
        outcome: null,
      },
      {
        position: 1,
        creatorId: 'c2',
        operationId: null,
        state: 'queued',
        outcome: null,
      },
    ],
  });
  assert.equal(
    pausedBatch.pauseDetail.message,
    '小红书暂时限制访问（HTTP 461），风控冷却剩余约 2 分钟',
  );
  assert.equal(pausedBatch.pauseDetail.canResume, false);

  const resumeFlags = [];
  let advanceCalls = 0;
  const updates = [];
  const resumed = await advancePersistentBatch(
    pausedBatch,
    async (_id, resume) => {
      resumeFlags.push(resume);
      advanceCalls++;
      if (advanceCalls === 1) {
        return {
          ...pausedBatch,
          state: 'running',
          items: [
            {
              position: 0,
              creatorId: 'c1',
              operationId: 't1',
              state: 'partial',
              outcome: {
                status: 'partial',
                added: 0,
                failureScope: 'article',
                failedCount: 1,
              },
            },
            { position: 1, creatorId: 'c2', operationId: null, state: 'queued' },
          ],
        };
      }
      return {
        ...pausedBatch,
        state: 'running',
        items: [
          {
            position: 0,
            creatorId: 'c1',
            operationId: 't1',
            state: 'partial',
            outcome: {
              status: 'partial',
              added: 0,
              failureScope: 'article',
              failedCount: 1,
            },
          },
          { position: 1, creatorId: 'c2', operationId: 't2', state: 'reserved' },
        ],
      };
    },
    async () => pausedBatch,
    () => false,
    (next) => updates.push(next),
    { resume: true },
  );
  assert.equal(advanceCalls, 2);
  assert.deepEqual(resumeFlags, [true, false]);
  assert.equal(updates.length, 2);
  assert.equal(resumed.items[1].state, 'reserved');

  let stillPausedCalls = 0;
  const stillPaused = await advancePersistentBatch(
    pausedBatch,
    async () => {
      stillPausedCalls++;
      return pausedBatch;
    },
    async () => pausedBatch,
    () => false,
    () => {},
  );
  assert.equal(stillPausedCalls, 1);
  assert.equal(stillPaused.state, 'paused');

  const openBrowserBatch = parsePersistentCreatorBatch({
    id: '66666666-6666-4666-8666-666666666666',
    state: 'paused',
    pauseDetail: {
      code: 'XHS_SOURCE_SESSION_MISSING',
      message: '请先在弹出的小红书浏览器窗口中扫码登录，登录完成后点击继续更新。',
      canResume: true,
      action: 'open_browser',
    },
    items: [],
  });
  assert.equal(openBrowserBatch.pauseDetail.action, 'open_browser');

  const clearFenceBatch = parsePersistentCreatorBatch({
    id: '77777777-7777-4777-8777-777777777777',
    state: 'paused',
    pauseDetail: {
      code: 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED',
      message: '本地残留了历史风控锁定状态，点击「解除本地风控锁定」后即可继续更新。',
      canResume: false,
      action: 'clear_fence',
    },
    items: [],
  });
  assert.equal(clearFenceBatch.pauseDetail.action, 'clear_fence');
});
