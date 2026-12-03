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

const { extractDirectXhsProfileId, findSubscribedCreatorByInput } = loadTs(
  'apps/web/src/utils/xiaohongshu-subscription.ts',
);

const sampleCreators = [
  {
    id: 'creator-1',
    displayName: '上海学而优',
    profileUrl: 'https://www.xiaohongshu.com/user/profile/65a75efb000000000800a7bd',
    externalAuthorId: '65a75efb000000000800a7bd',
    groupId: null,
    enabled: true,
  },
  {
    id: 'creator-2',
    displayName: '上海学而优教育',
    profileUrl: 'https://www.xiaohongshu.com/user/profile/abc123_XYZ',
    externalAuthorId: null,
    groupId: 'group-1',
    enabled: false,
  },
];

test('extractDirectXhsProfileId extracts unambiguous direct profile URLs only', () => {
  assert.equal(
    extractDirectXhsProfileId(
      'https://www.xiaohongshu.com/user/profile/65a75efb000000000800a7bd',
    ),
    '65a75efb000000000800a7bd',
  );
  assert.equal(
    extractDirectXhsProfileId(
      '看看主页 https://xiaohongshu.com/user/profile/65a75efb000000000800a7bd?xsec_token=abc&xsec_source=pc_user 快关注',
    ),
    '65a75efb000000000800a7bd',
  );
  assert.equal(
    extractDirectXhsProfileId('https://xhslink.cn/o/123456'),
    null,
  );
  assert.equal(
    extractDirectXhsProfileId(
      'https://www.xiaohongshu.com/explore/65a75efb000000000800a7bd',
    ),
    null,
  );
  assert.equal(
    extractDirectXhsProfileId(
      'https://www.xiaohongshu.com/user/profile/id_one https://www.xiaohongshu.com/user/profile/id_two',
    ),
    null,
  );
});

test('findSubscribedCreatorByInput matches by externalAuthorId or canonical profileUrl', () => {
  assert.equal(
    findSubscribedCreatorByInput(
      'https://www.xiaohongshu.com/user/profile/65a75efb000000000800a7bd?xsec_token=test',
      sampleCreators,
    )?.id,
    'creator-1',
  );
  assert.equal(
    findSubscribedCreatorByInput(
      'https://xiaohongshu.com/user/profile/abc123_XYZ',
      sampleCreators,
    )?.id,
    'creator-2',
  );
  assert.equal(
    findSubscribedCreatorByInput(
      '@上海学而优 https://xhslink.cn/o/abc',
      sampleCreators,
    ),
    null,
  );
  assert.equal(
    findSubscribedCreatorByInput(
      'https://www.xiaohongshu.com/user/profile/unsubscribed_id',
      sampleCreators,
    ),
    null,
  );
});

test('xiaohongshu page surfaces clear duplicate subscription notice without re-subscribing', () => {
  const page = fs.readFileSync(
    path.join(root, 'apps/web/src/pages/feeds/xiaohongshu.tsx'),
    'utf8',
  );

  assert.match(page, /aria-label="已订阅博主提醒"/);
  assert.match(page, /该博主已订阅，无需重复订阅/);
  assert.match(page, /该博主已在订阅列表中（当前已停用）/);
  assert.match(page, /toast\.info\(`该博主「\$\{result\.author\.name\}」已订阅`\)/);
  assert.match(page, /前往查看/);

  const alreadyBranch = page.slice(
    page.indexOf('aria-label="已订阅博主提醒"'),
    page.indexOf('aria-label="确认订阅作者"'),
  );
  assert.doesNotMatch(alreadyBranch, /aria-label="订阅文件夹"/);

  const viewExistingBlock = page.slice(
    page.indexOf('const handleViewExistingCreator ='),
    page.indexOf('const handleResolve ='),
  );
  assert.doesNotMatch(viewExistingBlock, /subscribe\.mutate/);
  assert.match(viewExistingBlock, /selectCreator\(existingId\)/);
});

test('xiaohongshu sidebar creator row uses flex alignment without float and supports compact metrics', () => {
  const css = fs.readFileSync(
    path.join(root, 'apps/web/src/index.css'),
    'utf8',
  );
  const avatarBlock = css.slice(
    css.indexOf('.xhs-creator-avatar {'),
    css.indexOf('.xhs-creator-avatar {') + 360,
  );
  assert.doesNotMatch(avatarBlock, /float:\s*left/);
  assert.match(css, /\.mac-sidebar-item\.xhs-creator-item\s*\{/);

  const engagement = fs.readFileSync(
    path.join(root, 'apps/web/src/components/XhsEngagement.tsx'),
    'utf8',
  );
  assert.match(engagement, /compact\?:\s*boolean/);
  assert.match(engagement, /text-inherit/);

  const page = fs.readFileSync(
    path.join(root, 'apps/web/src/pages/feeds/xiaohongshu.tsx'),
    'utf8',
  );
  assert.match(page, /mac-sidebar-item xhs-creator-item/);
  assert.match(page, /compact\s+showUpdatedAt=\{false\}/);
});
