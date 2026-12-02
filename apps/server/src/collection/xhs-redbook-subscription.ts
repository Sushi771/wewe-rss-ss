import {
  sourceOriginalLink,
  sourceUserPcLink,
} from './xhs-source-original-link';
import type { XhsOriginalLinkResult } from '@wewe-rss/shared';
import { RedbookClient, RedbookUserPageOptions } from './redbook-client';
import {
  mapRedbookDetail,
  mapRedbookBasicDetail,
  inspectRedbookDetail,
  mapRedbookPage,
  RedbookMediaTransport,
} from './redbook-response';
import { XhsSubscriptionSource } from './xhs-subscription.service';
import { XhsAuthor } from '@wewe-rss/shared';
import { XhsShortLinkResolver } from './xhs-short-link';
import {
  XhsSubscriptionError,
  XhsSourceParseError,
  XhsDetailIdentityMismatchError,
} from './xhs-subscription-errors';
import {
  extractXhsMediaManifest,
  selectXhsNativeDetail,
} from './xhs-native-media';
import { inspectLimitedRecovery } from './xhs-limited-recovery-inspect';
import {
  mapXhsComments,
  xhsExactCount,
  xhsNoteMetrics,
  xhsProfileMetrics,
} from './xhs-engagement-contract';

const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new XhsSubscriptionError('XHS_PROFILE_SCHEMA_UNRECOGNIZED');
  return v as Record<string, unknown>;
};
const id = (v: unknown) => {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(v))
    throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
  return v;
};
/** The public upstream returns unknown. Supply a parser only for a separately
 * reviewed profile schema; never guess basic_info or public HTML fields. */
export type XhsProfileParser = (
  raw: unknown,
  expectedAuthorId: string,
) => XhsAuthor;
const unknownProfile: XhsProfileParser = () => {
  throw new XhsSubscriptionError('XHS_PROFILE_SCHEMA_UNRECOGNIZED');
};
type Access = {
  token: string;
  source: string;
  expiresAt: number;
  originalUrl?: string;
  linkChecked?: boolean;
  revision?: number;
};
type Options = {
  profileParser?: XhsProfileParser;
  shortLinks?: XhsShortLinkResolver;
  /** Private memory lifetime, not an assertion of platform token validity. */
  contextLifetimeMs?: number;
  now?: () => number;
};
export class RedbookSubscriptionAdapter implements XhsSubscriptionSource {
  private readonly rebuildCursors = new Map<
    string,
    { cursor: string | null; ended: boolean; expiresAt: number }
  >();
  private revision = 0;
  private readonly minimumRevision = new Map<string, number>();
  private readonly tokens = new Map<string, Access>();
  private readonly authors = new Map<string, Access>();
  private readonly now: () => number;
  private readonly lifetime: number;
  private readonly shortLinks: XhsShortLinkResolver;
  private readonly profileParser: XhsProfileParser;
  constructor(
    private readonly client: Pick<
      RedbookClient,
      'getUserInfo' | 'getUserNotes' | 'getNoteById'
    > &
      Partial<Pick<RedbookClient, 'getComments' | 'getSubComments'>>,
    options: Options = {},
    private readonly media?: RedbookMediaTransport,
  ) {
    this.now = options.now ?? Date.now;
    this.lifetime = options.contextLifetimeMs ?? 24 * 60 * 60_000;
    if (!Number.isSafeInteger(this.lifetime) || this.lifetime <= 0)
      throw Error('XHS_CONTEXT_POLICY_INVALID');
    this.shortLinks = options.shortLinks ?? new XhsShortLinkResolver();
    this.profileParser = options.profileParser ?? unknownProfile;
  }
  private access(token: string, source: string): Access {
    if (
      token.length > 4096 ||
      source.length > 128 ||
      /[\x00-\x20\x7f]/.test(token + source)
    )
      throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_EXPIRED');
    return { token, source, expiresAt: this.now() + this.lifetime };
  }
  clearAccessContext() {
    for (const access of [...this.tokens.values(), ...this.authors.values()]) {
      access.token = '';
      access.source = '';
      access.originalUrl = undefined;
    }
    this.rebuildCursors.clear();
    this.minimumRevision.clear();
    this.tokens.clear();
    this.authors.clear();
  }
  hasAuthorContext(authorId: string): boolean {
    const access = this.authors.get(authorId);
    return !!access && access.expiresAt > this.now();
  }
  hasNoteContext(authorId: string, noteId: string): boolean {
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    return !!access && access.expiresAt > this.now();
  }
  /** A verified public identity needs no invented share token. The normal list
   * client supports empty/default options; the actual response decides access. */
  restoreDefaultAuthorAccess(authorId: string) {
    id(authorId);
    if (!this.hasAuthorContext(authorId))
      this.authors.set(authorId, this.access('', ''));
  }
  private options(authorId: string): RedbookUserPageOptions {
    const context = this.authors.get(authorId);
    if (!context || context.expiresAt <= this.now())
      throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_EXPIRED');
    return { xsecToken: context.token, xsecSource: context.source };
  }
  /** Rebuild only from the existing public profile/list flow. No token is saved. */
  async restoreContext(
    authorId: string,
    noteId?: string,
    signal?: AbortSignal,
    forOriginalLink = false,
    fromFirstPage = false,
  ) {
    id(authorId);
    if (noteId) id(noteId);
    const author = this.authors.get(authorId);
    if (!author || author.expiresAt <= this.now()) {
      this.rebuildCursors.delete(authorId);
      if (forOriginalLink) {
        this.restoreDefaultAuthorAccess(authorId);
      } else {
        const resolved = await this.resolve(
          `https://www.xiaohongshu.com/user/profile/${authorId}`,
        );
        if (resolved.author.id !== authorId)
          throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      }
    }
    if (!noteId) return;
    const key = JSON.stringify([authorId, noteId]);
    const cached = this.tokens.get(key);
    if (
      cached &&
      cached.expiresAt > this.now() &&
      (!forOriginalLink || cached.linkChecked)
    )
      return;
    const prior = fromFirstPage ? undefined : this.rebuildCursors.get(authorId);
    if (prior && prior.expiresAt > this.now() && prior.ended)
      throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_UNAVAILABLE');
    let cursor: string | null =
      prior && prior.expiresAt > this.now() ? prior.cursor : null;
    const seen = new Set<string | null>();
    do {
      if (signal?.aborted)
        throw new XhsSubscriptionError('XHS_TASK_INTERRUPTED');
      if (seen.has(cursor)) throw new XhsSubscriptionError('XHS_CURSOR_CYCLE');
      seen.add(cursor);
      const page = await this.list(authorId, cursor, signal);
      if (!fromFirstPage)
        this.rebuildCursors.set(authorId, {
          cursor: page.nextCursor,
          ended: page.nextCursor === null,
          expiresAt: this.now() + this.lifetime,
        });
      if (page.notes.some((note) => note.noteId === noteId)) return;
      cursor = page.nextCursor;
    } while (cursor !== null);
    throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_UNAVAILABLE');
  }
  async resolve(
    raw: string,
    inspect?: (
      value: ReturnType<typeof inspectLimitedRecovery>,
      media?: ReturnType<typeof extractXhsMediaManifest>,
    ) => void,
  ) {
    const revision = ++this.revision;
    const url = await this.shortLinks.resolve(raw);
    const inputKind = url.pathname.startsWith('/user/profile/')
      ? ('profile' as const)
      : ('note' as const);
    const token = url.searchParams.get('xsec_token') ?? '',
      source = url.searchParams.get('xsec_source') ?? '';
    let author: XhsAuthor;
    if (inputKind === 'profile') {
      const authorId = id(url.pathname.split('/').filter(Boolean).pop());
      const access = this.access(token, source);
      const rawProfile = await this.client.getUserInfo(authorId, {
        xsecToken: access.token,
        xsecSource: access.source,
      });
      try {
        author = this.profileParser(rawProfile, authorId);
      } catch (e) {
        if (e instanceof XhsSubscriptionError) throw e;
        throw new XhsSubscriptionError('XHS_PROFILE_SCHEMA_UNRECOGNIZED');
      }
      if (!author || author.id !== authorId)
        throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      this.authors.set(authorId, access);
    } else {
      const noteId = id(url.pathname.split('/').filter(Boolean).pop());
      if (!token) throw new XhsSubscriptionError('XHS_NOTE_TOKEN_REQUIRED');
      const access = this.access(token, source || 'pc_share');
      const rawDetail = record(
        await this.client.getNoteById(noteId, access.token, access.source),
      );
      if (!Array.isArray(rawDetail.items) || rawDetail.items.length !== 1)
        throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      const item = record(rawDetail.items[0]),
        card = record(item.note_card),
        user = record(card.user);
      if (item.id !== noteId || card.note_id !== noteId)
        throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      const authorId = id(user.user_id);
      if (
        typeof user.nickname !== 'string' ||
        !user.nickname.trim() ||
        user.nickname.length > 120
      )
        throw new XhsSubscriptionError('XHS_AUTHOR_NAME_MISSING');
      author = {
        id: authorId,
        name: user.nickname.trim(),
        profileUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
      };
      if (inspect) {
        const note = inspectLimitedRecovery(rawDetail, authorId, noteId);
        let media: ReturnType<typeof extractXhsMediaManifest> | undefined;
        try {
          media = extractXhsMediaManifest(rawDetail, authorId, noteId);
        } catch {
          /* preserve valid basic data */
        }
        inspect(note, media);
      }
      access.originalUrl = sourceOriginalLink(raw, url, noteId);
      access.linkChecked = true;
      const key = JSON.stringify([authorId, noteId]);
      if (
        Math.max(
          this.tokens.get(key)?.revision ?? -1,
          this.minimumRevision.get(key) ?? -1,
        ) <= revision
      )
        this.tokens.set(key, { ...access, revision });
      // A note token never becomes an author-profile token.
      if (!this.authors.has(authorId))
        this.authors.set(authorId, this.access('', ''));
    }
    if (
      !author.name?.trim() ||
      author.name.length > 120 ||
      author.profileUrl !==
        `https://www.xiaohongshu.com/user/profile/${author.id}`
    )
      throw new XhsSubscriptionError('XHS_PROFILE_SCHEMA_UNRECOGNIZED');
    return { inputKind, author };
  }
  async list(authorId: string, cursor: string | null, signal?: AbortSignal) {
    const revision = ++this.revision;
    const response = await this.client.getUserNotes(authorId, cursor ?? '', {
      ...this.options(authorId),
      ...(signal ? { signal } : {}),
    });
    let raw: Record<string, unknown>, page: ReturnType<typeof mapRedbookPage>;
    try {
      raw = record(response);
      page = mapRedbookPage(raw, authorId);
    } catch (error) {
      // Fixed local classification only; do not persist upstream data or errors.
      if (error instanceof Error && error.message === 'REDBOOK_AUTHOR_MISMATCH')
        throw error;
      const notes = (response as any)?.notes;
      if (
        Array.isArray(notes) &&
        notes.some(
          (note: any) =>
            typeof note?.user?.user_id !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,128}$/.test(note.user.user_id),
        )
      )
        throw error;
      if (
        Array.isArray(notes) &&
        notes.some((note: any) => note.user.user_id !== authorId)
      )
        throw new Error('REDBOOK_AUTHOR_MISMATCH');
      throw new XhsSourceParseError('XHS_LIST_PARSE_FAILED');
    }
    for (const [key, access] of this.tokens)
      if (access.expiresAt <= this.now()) this.tokens.delete(key);
    // No arbitrary all-entry eviction: earlier pages remain usable for large jobs.
    const notes = page.notes.map((n, i) => {
      const key = JSON.stringify([authorId, n.noteId]);
      const prior = this.tokens.get(key);
      const access = this.access(n.xsecToken, 'pc_user');
      // Official Web User-route contract with the checked list identity.
      // A supplied complete URL takes priority while its live token matches.
      if (prior && prior.expiresAt > this.now() && prior.token === n.xsecToken)
        access.originalUrl = prior.originalUrl;
      access.originalUrl ??= sourceUserPcLink(n.noteId, n.xsecToken);
      access.linkChecked = true;
      if (
        Math.max(prior?.revision ?? -1, this.minimumRevision.get(key) ?? -1) <=
        revision
      )
        this.tokens.set(key, { ...access, revision });
      const source = record((raw.notes as unknown[])[i]);
      const card =
        source.note_card === undefined ? source : record(source.note_card);
      const title =
        typeof card.display_title === 'string'
          ? card.display_title
          : typeof card.title === 'string'
            ? card.title
            : '';
      const likedCount =
        card.interact_info &&
        typeof card.interact_info === 'object' &&
        !Array.isArray(card.interact_info)
          ? xhsExactCount(
              (card.interact_info as Record<string, unknown>).liked_count,
            )
          : null;
      return {
        authorId,
        noteId: n.noteId,
        title,
        publishedAt: 0,
        kind:
          card.type === 'video' ? ('video' as const) : ('image-text' as const),
        ...(likedCount !== null ? { likedCount } : {}),
      };
    });
    return { authorId, notes, nextCursor: page.nextCursor };
  }
  cachedOriginalLink(
    authorId: string,
    noteId: string,
  ): XhsOriginalLinkResult | undefined {
    id(authorId);
    id(noteId);
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    if (!access || access.expiresAt <= this.now()) return;
    if (access.originalUrl) return { state: 'ready', url: access.originalUrl };
    if (access.linkChecked)
      return {
        state: 'not_ready',
        code: 'XHS_ORIGINAL_LINK_SOURCE_UNAVAILABLE',
      };
  }
  async prepareOriginalLink(
    authorId: string,
    noteId: string,
    refreshContext = false,
  ): Promise<XhsOriginalLinkResult> {
    if (refreshContext) {
      this.minimumRevision.set(
        JSON.stringify([authorId, noteId]),
        ++this.revision,
      );
      const cached = this.tokens.get(JSON.stringify([authorId, noteId]));
      if (cached) {
        cached.originalUrl = undefined;
        cached.linkChecked = false;
      }
    }
    try {
      await this.restoreContext(
        authorId,
        noteId,
        undefined,
        true,
        refreshContext,
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'REDBOOK_AUTHOR_MISMATCH')
        throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      throw error;
    }
    return (
      this.cachedOriginalLink(authorId, noteId) ?? {
        state: 'not_ready',
        code: 'XHS_ORIGINAL_LINK_CONTEXT_UNAVAILABLE',
      }
    );
  }
  async basicDetailWithMedia(
    authorId: string,
    noteId: string,
    signal?: AbortSignal,
  ) {
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    if (!access || access.expiresAt <= this.now())
      throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_EXPIRED');
    const raw = await this.client.getNoteById(
      noteId,
      access.token,
      access.source,
      signal,
    );
    let basic: ReturnType<typeof mapRedbookBasicDetail>;
    try {
      basic = mapRedbookBasicDetail(raw, authorId, noteId);
    } catch (error) {
      // An incomplete or mismatched identity cannot settle the original fence.
      // Only a response bound to the requested author and note is a local parse failure.
      const detail = raw as any;
      const item =
        Array.isArray(detail?.items) && detail.items.length === 1
          ? detail.items[0]
          : undefined;
      const card = item?.note_card;
      const validId = (value: unknown): value is string =>
        typeof value === 'string' &&
        !!value &&
        value.length <= 128 &&
        !/\s|[\u0000-\u001f\u007f]/.test(value);
      if (
        !validId(item?.id) ||
        !validId(card?.note_id) ||
        !validId(card?.user?.user_id)
      )
        throw error;
      if (
        item.id !== noteId ||
        card.note_id !== noteId ||
        card.user.user_id !== authorId
      )
        throw new XhsDetailIdentityMismatchError();
      throw new XhsSourceParseError('XHS_DETAIL_PARSE_FAILED');
    }
    // Media is optional: malformed or absent images must never discard the basic response.
    try {
      return { basic, media: extractXhsMediaManifest(raw, authorId, noteId) };
    } catch {
      return { basic, media: null };
    }
  }
  async basicDetail(authorId: string, noteId: string, signal?: AbortSignal) {
    return (await this.basicDetailWithMedia(authorId, noteId, signal)).basic;
  }
  async detail(authorId: string, noteId: string, signal?: AbortSignal) {
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    if (!access || access.expiresAt <= this.now())
      throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_EXPIRED');
    const media =
      this.media &&
      ((url: URL, options: Parameters<RedbookMediaTransport>[1]) =>
        this.media!(url, {
          ...options,
          signal: signal
            ? AbortSignal.any([signal, options.signal])
            : options.signal,
        }));
    const raw = await this.client.getNoteById(
      noteId,
      access.token,
      access.source,
      signal,
    );
    // The basic projection proves the author, note and publication time before
    // treating a synchronous content failure as local to this one note. No
    // media request has started at this point.
    const basic = mapRedbookBasicDetail(raw, authorId, noteId);
    if (basic.publishedAt === null)
      throw new Error('REDBOOK_PUBLICATION_TIME_REJECTED');
    let selected: ReturnType<typeof selectXhsNativeDetail>;
    try {
      selected = selectXhsNativeDetail(raw, authorId, noteId);
      inspectRedbookDetail(selected, authorId, noteId);
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'XHS_NATIVE_DETAIL_INVALID',
          'XHS_NATIVE_MEDIA_UNAVAILABLE',
          'REDBOOK_BODY_REJECTED',
          'REDBOOK_IMAGE_COUNT_REJECTED',
          'REDBOOK_SCHEMA_REJECTED',
        ].includes(error.message)
      )
        throw new XhsSourceParseError('XHS_DETAIL_PARSE_FAILED');
      throw error;
    }
    return mapRedbookDetail(selected, authorId, noteId, media);
  }
  async metrics(authorId: string, noteId?: string) {
    if (!noteId) {
      const raw = await this.client.getUserInfo(
        authorId,
        this.options(authorId),
      );
      let author: XhsAuthor;
      try {
        author = this.profileParser(raw, authorId);
      } catch (error) {
        if (error instanceof XhsSubscriptionError) throw error;
        throw new XhsSubscriptionError('XHS_PROFILE_SCHEMA_UNRECOGNIZED');
      }
      if (!author || author.id !== authorId)
        throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      return xhsProfileMetrics(raw);
    }
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    if (!access || access.expiresAt <= this.now())
      throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_EXPIRED');
    const raw = record(
      await this.client.getNoteById(noteId, access.token, access.source),
    );
    const items = raw.items;
    if (!Array.isArray(items) || items.length !== 1)
      throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
    const item = record(items[0]),
      card = record(item.note_card);
    if (
      item.id !== noteId ||
      card.note_id !== noteId ||
      record(card.user).user_id !== authorId
    )
      throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
    return xhsNoteMetrics(card);
  }
  async comments(
    authorId: string,
    noteId: string,
    cursor: string,
    rootId?: string,
  ) {
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    if (!access || access.expiresAt <= this.now())
      throw new XhsSubscriptionError('XHS_ACCESS_CONTEXT_EXPIRED');
    if (!this.client.getComments || !this.client.getSubComments)
      throw new XhsSubscriptionError('XHS_SOURCE_UNCONFIGURED');
    const raw = rootId
      ? await this.client.getSubComments(noteId, rootId, cursor)
      : await this.client.getComments(noteId, cursor, access.token);
    try {
      return mapXhsComments(raw, rootId ?? null);
    } catch (error) {
      // Only a recognisable received page is an item-local parse failure.
      const page = raw as any;
      if (
        !page ||
        !Array.isArray(page.comments) ||
        typeof page.has_more !== 'boolean'
      )
        throw error;
      throw new XhsSourceParseError('XHS_COMMENT_PARSE_FAILED');
    }
  }
}
