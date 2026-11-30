const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs');
const page = fs.readFileSync(
    'apps/web/src/pages/feeds/xiaohongshu.tsx',
    'utf8',
  ),
  filter = fs.readFileSync(
    'apps/web/src/components/XhsCombinedFilter.tsx',
    'utf8',
  ),
  css = fs.readFileSync('apps/web/src/index.css', 'utf8');
test('export presents scope and remembered directory before confirmation', () => {
  const modal = page.slice(
    page.indexOf('isOpen={exportOpen}'),
    page.indexOf('isOpen={adding}'),
  );
  for (const item of [
    'ContentExportScope',
    "value: 'selected'",
    "value: 'filtered'",
    "value: 'all'",
    '保存到 Obsidian 目录',
    'saveSettings?.directory',
    '开始导出',
  ])
    assert.ok(modal.includes(item), item);
  assert.match(
    modal,
    /handleLocalSave\(\s*false,\s*exportScope,\s*saveSettings\?\.directory/s,
  );
  assert.match(page, /useState<'obsidian' \| 'zip'>\(\s*'obsidian',?\s*\)/s);
  assert.match(modal, /onPress=\{\(\) => setExportOpen\(false\)\}/);
});
test('filter keeps native keyboard details and compact wrapping controls', () => {
  assert.match(filter, /<details className="xhs-combined-filter">/);
  assert.match(filter, /筛选/);
  assert.match(filter, /value\.mode/);
  assert.match(filter, /between/);
  assert.doesNotMatch(filter, /\.map\(conditionLabel\)/);
  assert.match(css, /\.xhs-condition-row select\s*\{[^}]*flex: 0 1 auto/s);
  assert.match(css, /\.xhs-condition-row input\s*\{[^}]*flex: 0 1 96px/s);
});
test('time and metric sorting uses table headers and preserves selection', () => {
  assert.match(page, /aria-sort=\{\s*metricOrder \|\| !timeOrder/s);
  assert.match(page, /nextTimeOrder\(timeOrder, !!metricOrder\)/);
  assert.doesNotMatch(page, /ContentSortControls/);
  const i = page.indexOf('nextTimeOrder(timeOrder, !!metricOrder)');
  assert.doesNotMatch(page.slice(i - 120, i + 160), /setSelectedIds/);
});
