import {
  ContentLoadMore,
  ContentSortControls,
  ContentSelectionHeader,
} from '@web/components/SubscriptionPrimitives';
import { READING_CACHE_TIME } from '@web/utils/reading-query-cache';
import {
  FC,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button, Spinner, Checkbox } from '@nextui-org/react';
import { trpc } from '@web/utils/trpc';
import { ArticleSort } from '@web/utils/feed-browse-state';
import { useArticleListPosition } from '@web/utils/use-article-list-position';
import { getLoadedSelection } from '@web/utils/feed-selection';
import { articleBodyState } from '@web/utils/article-body-state';
import { wechatOriginalUrl } from '@web/utils/wechat-original-url';
import { useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { ArticleFilter, formatShanghaiPublicationTime } from '@wewe-rss/shared';

interface ArticleListProps {
  search: string;
  articleFilter?: ArticleFilter;
  filterInvalid?: boolean;
  sort: ArticleSort;
  onSortChange: (sort: ArticleSort) => void;
  direction: 'asc' | 'desc';
  onDirectionChange: (direction: 'asc' | 'desc') => void;
  selectedIds: Set<string>;
  onSelectionChange: (selectedIds: Set<string>) => void;
  isSelectionDisabled?: boolean;
  collectionChannels?: Record<string, string>;
  dateFilter?: ReactNode;
  resetFilter?: ReactNode;
}

function metricDisplay(raw: string | null, key: 'read' | 'like' | 'favorite') {
  try {
    const metric = JSON.parse(raw || '{}')[key];
    return metric?.display ?? '未获取';
  } catch {
    return '未获取';
  }
}

const ArticleList: FC<ArticleListProps> = ({
  search,
  articleFilter = {},
  filterInvalid = false,
  sort,
  onSortChange: setSort,
  direction,
  onDirectionChange,
  selectedIds,
  onSelectionChange,
  isSelectionDisabled = false,
  collectionChannels = {},
  dateFilter,
  resetFilter,
}) => {
  const { id } = useParams();

  const mpId = id || '';
  const queryUtils = trpc.useUtils();
  const [preparingSearch, setPreparingSearch] = useState(false);
  const [searchPaused, setSearchPaused] = useState(false);
  const searchStatus = trpc.article.searchStatus.useQuery(undefined, {
    enabled: Boolean(search.trim()),
    retry: false,
    refetchInterval: (data, query) =>
      !search.trim() ||
      searchPaused ||
      query.state.status === 'error' ||
      data?.pending === 0
        ? false
        : 5000,
  });
  const { mutateAsync: prepareSearchBatch } =
    trpc.article.prepareSearch.useMutation();
  const searchActive = useRef(false);
  useEffect(
    () => () => {
      searchActive.current = false;
    },
    [],
  );
  const buildSearch = useCallback(async () => {
    if (searchActive.current) return;
    searchActive.current = true;
    setPreparingSearch(true);
    try {
      while (searchActive.current) {
        const status = await prepareSearchBatch();
        queryUtils.article.searchStatus.setData(undefined, status);
        if (!status.pending) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await Promise.all([
        queryUtils.article.list.invalidate(),
        queryUtils.article.summary.invalidate(),
      ]);
    } catch (error) {
      setSearchPaused(true);
      toast.error(
        error instanceof Error
          ? error.message
          : '正文搜索整理失败，已暂停自动重试，可手动继续',
      );
    } finally {
      searchActive.current = false;
      setPreparingSearch(false);
    }
  }, [prepareSearchBatch, queryUtils]);
  useEffect(() => {
    setSearchPaused(false);
    if (!search.trim()) searchActive.current = false;
  }, [search]);
  useEffect(() => {
    if (
      search.trim() &&
      searchStatus.data?.pending &&
      !searchPaused &&
      !searchActive.current
    )
      void buildSearch();
  }, [search, searchStatus.data?.pending, searchPaused, buildSearch]);

  const bodyRetry = trpc.article.retryBody.useMutation();
  const retryBody = async (articleId: string, title: string) => {
    try {
      const result = await bodyRetry.mutateAsync(articleId);
      if (result.status === 'available') toast.success(`${title}：正文可用`);
      else if (result.status === 'failed')
        toast.error(`${title}：正文重试失败`);
      else toast.warning(`${title}：正文暂不可用`);
    } catch {
      toast.error('正文重试失败，请稍后重试。');
    } finally {
      await Promise.all([
        queryUtils.article.list.invalidate(),
        queryUtils.article.summary.invalidate(),
      ]);
    }
  };
  const summary = trpc.article.summary.useQuery(
    {
      ...articleFilter,
      mpId,
      search: search || undefined,
    },
    { enabled: !filterInvalid, cacheTime: READING_CACHE_TIME },
  );

  useEffect(() => {
    onSelectionChange(new Set());
  }, [mpId, search, onSelectionChange]);

  const {
    data,
    fetchNextPage,
    isLoading,
    hasNextPage,
    isError,
    refetch,
    isFetching,
    isFetchingNextPage,
  } = trpc.article.list.useInfiniteQuery(
    {
      limit: 20,
      ...articleFilter,
      mpId: mpId,
      search: search || undefined,
      sort: collectionChannels[mpId] === 'wechat2rss' ? 'publishTime' : sort,
      direction,
    },
    {
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      enabled: !filterInvalid,
      cacheTime: READING_CACHE_TIME,
      keepPreviousData: false,
      retry: false,
    },
  );
  const listViewKey = JSON.stringify([
    mpId,
    search,
    articleFilter,
    sort,
    direction,
  ]);
  const activeView = useRef(listViewKey);
  activeView.current = listViewKey;
  const [nextPageFailed, setNextPageFailed] = useState(false);
  useEffect(() => {
    activeView.current = listViewKey;
    setNextPageFailed(false);
    return () => {
      activeView.current = '';
    };
  }, [listViewKey]);
  const loadNext = useCallback(async () => {
    try {
      const result = await fetchNextPage({ cancelRefetch: false });
      if (activeView.current === listViewKey) setNextPageFailed(result.isError);
      return result;
    } catch {
      if (activeView.current === listViewKey) setNextPageFailed(true);
    }
  }, [fetchNextPage, listViewKey]);

  const items = useMemo(() => {
    return filterInvalid ? [] : data?.pages.flatMap((page) => page.items) || [];
  }, [data, filterInvalid]);
  const hasWechat2Rss =
    collectionChannels[mpId] === 'wechat2rss' ||
    (!mpId && Object.values(collectionChannels).includes('wechat2rss')) ||
    items.some(
      (item) =>
        (collectionChannels[item.mpId] || item.feed?.collectionChannel) ===
        'wechat2rss',
    );
  const readSortingAvailable = !hasWechat2Rss && !!summary.data?.readAvailable;
  const likeSortingAvailable = !hasWechat2Rss && !!summary.data?.likeAvailable;

  useEffect(() => {
    if (!summary.isSuccess) return;
    if (
      (sort === 'readCount' && !readSortingAvailable) ||
      (sort === 'likeCount' && !likeSortingAvailable)
    )
      setSort('publishTime');
  }, [
    readSortingAvailable,
    likeSortingAvailable,
    sort,
    summary.isSuccess,
    setSort,
  ]);

  const position = useArticleListPosition({
    paused: false,
    viewKey: listViewKey,
    pageCount: data?.pages.length || 0,
    itemCount: items.length,
    loading: isLoading && !filterInvalid,
    fetching: isFetching,
    hasNext: Boolean(hasNextPage),
    failed: isError || filterInvalid,
    loadNext,
  });

  const handleSelectAll = (isSelected: boolean) => {
    if (isSelectionDisabled) return;
    if (isSelected) {
      onSelectionChange(new Set(items.map((item) => item.id)));
    } else {
      onSelectionChange(new Set());
    }
  };

  // Batch export moved to parent component for toolbar integration

  const selection = useMemo(
    () => getLoadedSelection(items, selectedIds),
    [items, selectedIds],
  );
  // Prune disappeared IDs before paint, so toolbar/export cannot imply hidden
  // rows are selected. Loading another page only adds loaded IDs, never selection.
  useLayoutEffect(() => {
    if (selection.visibleSelectedIds.size !== selectedIds.size)
      onSelectionChange(selection.visibleSelectedIds);
  }, [selection, selectedIds, onSelectionChange]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {search.trim() &&
        (preparingSearch ||
          (searchStatus.data?.pending ?? 0) > 0 ||
          searchStatus.error) && (
          <div
            className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs text-neutral-500"
            role="status"
          >
            {searchStatus.error ? (
              <span role="alert">正文索引状态读取失败</span>
            ) : (
              <span>
                正在建立正文搜索索引（剩余 {searchStatus.data?.pending ?? 0}{' '}
                篇）…
              </span>
            )}
            {preparingSearch ? (
              <Button
                size="sm"
                variant="light"
                onPress={() => {
                  searchActive.current = false;
                  setSearchPaused(true);
                }}
              >
                暂停
              </Button>
            ) : (
              (searchStatus.data?.pending ?? 0) > 0 && (
                <Button
                  size="sm"
                  variant="light"
                  onPress={() => {
                    setSearchPaused(false);
                    void buildSearch();
                  }}
                >
                  继续索引
                </Button>
              )
            )}
          </div>
        )}

      <div className="feed-filter-bar flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-neutral-200 px-3 py-1.5 dark:border-neutral-700">
        {dateFilter}
        <ContentSortControls
          sort={sort}
          onSortChange={(next) => {
            setSort(next as typeof sort);
            onSelectionChange(new Set());
          }}
          direction={direction}
          onDirectionChange={(next) => {
            onDirectionChange(next);
            onSelectionChange(new Set());
          }}
          options={[
            { value: 'publishTime', label: '发布时间' },
            ...(readSortingAvailable
              ? [{ value: 'readCount', label: '阅读量从高到低' }]
              : []),
            ...(likeSortingAvailable
              ? [{ value: 'likeCount', label: '点赞量从高到低' }]
              : []),
          ]}
        />
        {resetFilter}
      </div>

      {isError && (
        <div role="alert" className="px-3 py-2 text-sm text-red-600">
          文章加载失败，请重试。
          <Button size="sm" variant="light" onPress={() => refetch()}>
            重试
          </Button>
        </div>
      )}
      <div
        ref={position.scrollRef}
        onScroll={position.capturePosition}
        role="region"
        aria-label="文章列表"
        tabIndex={0}
        className="mt-2 min-h-0 flex-1 overflow-y-auto"
      >
        <div className="compact-list">
          <ContentSelectionHeader
            selected={selection.allSelected}
            indeterminate={selection.isIndeterminate}
            disabled={isSelectionDisabled || items.length === 0}
            onChange={handleSelectAll}
            title={
              <>
                文章标题
                {!filterInvalid &&
                  summary.data &&
                  ` · ${summary.data.articles} 篇`}
              </>
            }
          />

          {items?.map((item) => (
            <div
              key={item.id}
              data-article-id={item.id}
              className={`compact-row article-row ${
                item.bodyCached ? 'article-row-ready' : ''
              } content-article-row`}
            >
              <div className="compact-col-check">
                <Checkbox
                  aria-label={`选择文章：${item.title}`}
                  size="sm"
                  isDisabled={isSelectionDisabled}
                  isSelected={selectedIds.has(item.id)}
                  onValueChange={(isSelected) => {
                    if (isSelectionDisabled) return;
                    const next = new Set(selectedIds);
                    if (isSelected) next.add(item.id);
                    else next.delete(item.id);
                    onSelectionChange(next);
                  }}
                />
              </div>
              <a
                className="compact-title min-w-0 !whitespace-normal break-words text-[15px] hover:text-[#007AFF] dark:hover:text-[#0A84FF]"
                target="_blank"
                rel="noopener noreferrer"
                title={
                  wechatOriginalUrl(item.sourceUrl)
                    ? '在新标签页打开公众号原文'
                    : '未保存有效的公众号原文链接'
                }
                aria-label={
                  (wechatOriginalUrl(item.sourceUrl)
                    ? '打开原文：'
                    : '原文链接不可用：') + item.title
                }
                aria-disabled={!wechatOriginalUrl(item.sourceUrl)}
                onClick={position.capturePosition}
                href={wechatOriginalUrl(item.sourceUrl)}
                tabIndex={wechatOriginalUrl(item.sourceUrl) ? undefined : 0}
              >
                {item.title}
                {!wechatOriginalUrl(item.sourceUrl) && (
                  <span className="ml-2 text-xs font-normal text-neutral-500">
                    无原文链接
                  </span>
                )}
                {item.searchSnippet && (
                  <span
                    className="mt-1 block whitespace-normal break-words text-xs font-normal text-neutral-500"
                    data-search-snippet
                  >
                    正文：{item.searchSnippet.before}
                    <mark>{item.searchSnippet.match}</mark>
                    {item.searchSnippet.after}
                  </span>
                )}
              </a>
              <div className="content-article-metadata text-neutral-500">
                <div
                  className="flex flex-wrap items-center gap-2 text-xs md:flex-nowrap"
                  aria-live="polite"
                >
                  <span className={item.bodyCached ? 'sr-only' : undefined}>
                    {articleBodyState(item.bodyCached).current}
                  </span>
                  {!item.bodyCached && item.bodyRetry.allowed && (
                    <Button
                      size="sm"
                      variant="light"
                      aria-label={`重试正文：${item.title}`}
                      title="重新获取正文"
                      isDisabled={bodyRetry.isLoading}
                      isLoading={
                        bodyRetry.isLoading && bodyRetry.variables === item.id
                      }
                      onPress={() => retryBody(item.id, item.title)}
                    >
                      重试
                    </Button>
                  )}
                </div>
                {item.metrics &&
                  (collectionChannels[item.mpId] ||
                    item.feed?.collectionChannel) !== 'wechat2rss' && (
                    <span className="whitespace-normal break-words text-xs md:whitespace-nowrap">
                      阅读 {metricDisplay(item.metrics, 'read')} · 点赞{' '}
                      {metricDisplay(item.metrics, 'like')} · 收藏{' '}
                      {metricDisplay(item.metrics, 'favorite')}
                    </span>
                  )}
                <div className="flex w-full min-w-0 flex-wrap items-center justify-start gap-2 text-xs md:flex-nowrap md:justify-end">
                  <span className="truncate">
                    {item.feed?.mpName || '未知'}
                  </span>
                  <span className="opacity-30">|</span>
                  <span className="shrink-0">
                    {item.publishTime > 0
                      ? formatShanghaiPublicationTime(item.publishTime)
                      : '时间未知'}
                  </span>
                </div>
              </div>
            </div>
          ))}

          {isLoading && !filterInvalid && (
            <div className="flex justify-center p-4">
              <Spinner size="sm" />
            </div>
          )}

          {!isLoading &&
            !filterInvalid &&
            (hasNextPage || (isError && items.length > 0)) && (
              <ContentLoadMore
                loading={isFetchingNextPage}
                disabled={isFetching}
                error={isError}
                onLoad={() =>
                  void (isError && !nextPageFailed
                    ? refetch({ cancelRefetch: false })
                    : loadNext())
                }
              />
            )}

          {!isLoading &&
          !isFetching &&
          !isError &&
          !filterInvalid &&
          data?.pages.length &&
          hasNextPage === false &&
          items.length > 0 ? (
            <p
              data-article-pagination
              role="status"
              className="p-4 text-center text-xs text-neutral-500"
            >
              已显示当前筛选的全部 {items.length} 篇文章
            </p>
          ) : null}

          {!isLoading && !isError && items?.length === 0 && (
            <div className="p-10 text-center text-sm text-neutral-400">
              {filterInvalid ? '请修正日期范围' : '当前筛选暂无文章'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default ArticleList;
