const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  path = require('path'),
  vm = require('vm');
const ts = require(
    require.resolve('typescript', {
      paths: [path.resolve(__dirname, '../apps/web')],
    }),
  ),
  context = { exports: {} };
vm.runInNewContext(
  ts.transpileModule(
    fs.readFileSync(
      path.join(__dirname, '../apps/web/src/utils/xhs-metric-sort.ts'),
      'utf8',
    ),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText,
  context,
);
const { nextMetricOrder, nextTimeOrder, orderNotes } = context.exports;
test('publication time cycles ascending, descending and default without altering selection', () => {
  assert.equal(nextTimeOrder(null, false), 'asc');
  assert.equal(nextTimeOrder('asc', false), 'desc');
  assert.equal(nextTimeOrder('desc', false), null);
  assert.equal(nextTimeOrder('desc', true), 'asc');
});
test('all four headers cycle descending, ascending, saved time; another starts descending', () => {
  for (const metric of ['likes', 'collects', 'shares', 'comments']) {
    const desc = nextMetricOrder(null, metric),
      asc = nextMetricOrder(desc, metric);
    assert.equal(desc.direction, 'desc');
    assert.equal(asc.direction, 'asc');
    assert.equal(nextMetricOrder(asc, metric), null);
    assert.equal(
      nextMetricOrder(asc, metric === 'likes' ? 'shares' : 'likes').direction,
      'desc',
    );
  }
});
test('full result sorted before paging; unknown last in both directions, zero retained, stable ties', () => {
  const rows = Array.from({ length: 61 }, (_, i) => ({
    id: String(i).padStart(3, '0'),
    publishTime: 100 + i,
    metrics: { values: { likes: i < 2 ? null : i % 3 === 0 ? 0 : i } },
  }));
  for (const direction of ['asc', 'desc']) {
    const ordered = orderNotes(rows, { metric: 'likes', direction }, 'asc');
    assert.equal(ordered[60].id, '001');
    assert.equal(ordered[59].id, '000');
    assert.equal(ordered.length, 61);
    assert.equal(
      ordered.slice(0, 20)[0].metrics.values.likes,
      direction === 'asc' ? 0 : 59,
    );
    assert.equal(rows[0].id, '000');
  }
  assert.equal(orderNotes(rows, null, 'asc')[0].id, '000');
  assert.equal(orderNotes(rows, null, 'desc')[0].id, '060');
});
test('time restoration is independent from metric filters and does not reinterpret zero', () => {
  const rows = [
    { id: 'b', publishTime: 8, metrics: { values: { likes: 0 } } },
    { id: 'a', publishTime: 8, metrics: null },
    { id: 'c', publishTime: 0, metrics: null },
  ];
  assert.equal(
    orderNotes(rows, { metric: 'likes', direction: 'asc' }, 'desc')[0].id,
    'b',
  );
  assert.equal(
    orderNotes(rows, null, 'desc')
      .map((r) => r.id)
      .join(','),
    'a,b,c',
  );
});
test('page removes comment entry, panel state and query; original prepare/export remain', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../apps/web/src/pages/feeds/xiaohongshu.tsx'),
    'utf8',
  );
  assert(
    !/XhsEngagementPanel|setNoteId|dataNote|查看互动与评论|互动 \/ 评论/.test(
      source,
    ),
  );
  assert(source.includes('prepareOriginalLink'));
  assert(source.includes('utils.client.xiaohongshu.export.mutate'));
  assert(source.includes('signal: controller.signal'));
  assert(source.indexOf('orderNotes(') < source.indexOf('visibleNotes.slice('));
  assert(source.includes('aria-sort='));
});
