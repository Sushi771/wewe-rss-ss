import { enabledWechat2RssFeedIds } from './provider-registry';

type ChannelFeed = {
  id: string;
  collectionChannel?: string | null;
  publicAlbumIds?: string | null;
  localDirectory?: string | null;
};

export type CollectionRoute = {
  channel: 'wechat2rss' | 'unavailable';
  selectedBy: 'saved' | 'environment' | 'legacy' | 'invalid';
};

/** Existing legacy values are historical. Only an explicitly enabled feed uses Wechat2RSS. */
export function resolveCollectionRoute(feed: ChannelFeed): CollectionRoute {
  const enabled = enabledWechat2RssFeedIds().has(feed.id);
  if (feed.collectionChannel != null) {
    if (feed.collectionChannel === 'wechat2rss')
      return process.env.WECHAT2RSS_ENABLED === '1'
        ? { channel: 'wechat2rss', selectedBy: 'saved' }
        : { channel: 'unavailable', selectedBy: 'invalid' };
    return { channel: 'unavailable', selectedBy: 'invalid' };
  }
  return enabled
    ? { channel: 'wechat2rss', selectedBy: 'environment' }
    : { channel: 'unavailable', selectedBy: 'legacy' };
}
