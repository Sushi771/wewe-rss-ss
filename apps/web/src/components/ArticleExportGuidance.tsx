export default function ArticleExportGuidance({
  format,
  zipAvailable,
}: {
  singleFeed?: boolean;
  scope?: 'selected' | 'filtered' | 'all';
  format: 'obsidian' | 'zip';
  zipAvailable: boolean;
}) {
  if (format !== 'obsidian' && zipAvailable) return null;
  return (
    <div className="space-y-1 text-xs text-neutral-500">
      {format === 'obsidian' && <p>单次最多导出 5000 篇，已有文件自动跳过。</p>}
      {!zipAvailable && <p>ZIP 仅支持单个公众号导出。</p>}
    </div>
  );
}
