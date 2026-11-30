import { useState } from 'react';
import { trpc } from '@web/utils/trpc';

/** Read saved comments only; opening this view never starts source collection. */
export default function XhsSavedComments({
  creatorId,
  noteId,
}: {
  creatorId: string;
  noteId: string;
}) {
  const [offset, setOffset] = useState(0);
  const page = trpc.xiaohongshu.engagement.useQuery(
    { creatorId, noteId, offset, limit: 100 },
    { retry: false },
  );
  if (page.isLoading) return <p role="status">正在加载评论…</p>;
  if (page.error || !page.data)
    return (
      <div role="alert" className="text-sm">
        评论加载失败。
        <button
          type="button"
          className="ml-2 underline"
          onClick={() => void page.refetch()}
        >
          重试
        </button>
      </div>
    );
  const { comments, totalSaved, returned } = page.data;
  const roots = comments.filter((comment) => comment.rootId === null);
  const replies = comments.filter((comment) => comment.rootId !== null);
  const render = (comment: (typeof comments)[number]) => (
    <li key={comment.id}>
      <span>
        {comment.authorName || '匿名用户'}：{comment.content}
      </span>
      {comment.likes != null ? ` · 赞 ${comment.likes}` : ''}
    </li>
  );
  return (
    <section
      aria-label="已保存评论"
      className="min-w-0 space-y-2 break-words text-sm"
    >
      {totalSaved > 0 && (
        <p className="text-xs text-neutral-500">共 {totalSaved} 条已保存评论</p>
      )}
      {!comments.length && <p className="text-neutral-500">暂无已保存评论</p>}
      <ul className="space-y-2">
        {roots.map((root) => (
          <li key={root.id}>
            <span>
              {root.authorName || '匿名用户'}：{root.content}
              {root.likes != null ? ` · 赞 ${root.likes}` : ''}
            </span>
            {replies.some((reply) => reply.rootId === root.id) && (
              <details className="mt-1 pl-3 text-xs text-neutral-600 dark:text-neutral-400">
                <summary className="cursor-pointer">查看回复</summary>
                <ul className="mt-1 space-y-1">
                  {replies
                    .filter((reply) => reply.rootId === root.id)
                    .map(render)}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
      {replies.some(
        (reply) => !roots.some((root) => root.id === reply.rootId),
      ) && (
        <>
          <p className="text-xs text-neutral-500">其他回复</p>
          <ul className="space-y-1 text-xs">
            {replies
              .filter(
                (reply) => !roots.some((root) => root.id === reply.rootId),
              )
              .map(render)}
          </ul>
        </>
      )}
      {totalSaved > 100 && (
        <div className="flex gap-3 pt-2 text-xs">
          <button
            type="button"
            disabled={offset === 0}
            className="disabled:opacity-40"
            onClick={() => setOffset(Math.max(0, offset - 100))}
          >
            上一页
          </button>
          <button
            type="button"
            disabled={offset + returned >= totalSaved || returned === 0}
            className="disabled:opacity-40"
            onClick={() => setOffset(offset + returned)}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}
