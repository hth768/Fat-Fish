import { randomUUID } from 'node:crypto';
import { externalDataBlock } from './external-data.ts';

export const publicActions = ['public_capabilities', 'public_feeds', 'public_detail', 'public_comments', 'public_like', 'public_upvote', 'public_forward'] as const;
type PublicAction = typeof publicActions[number];
type Row = Record<string, unknown>;
type Reference = { kind: 'feed'; feed: Row } | { kind: 'page'; cursor: string; feedId?: string };

function object(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

// QQ 的正文和评论都可能是由多个文本、提及等条目组成的富文本。
function readable(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value;
  if (depth >= 6) return '';
  if (Array.isArray(value)) return value.map(part => readable(part, depth + 1)).join('');
  const row = object(value);
  if (row) {
    for (const key of ['content', 'text', 'plain_text', 'summary', 'texts', 'rich_text', 'richtext', 'contents', 'text_list', 'title', 'desc', 'nickname', 'nick']) {
      const text = readable(row[key], depth + 1);
      if (text) return text;
    }
  }
  return '';
}

function author(value: unknown): string {
  const row = object(value);
  return readable(row?.nick ?? row?.nickname ?? row?.name) || String(row?.uin ?? '');
}

function preview(feed: Row, limit: number) {
  const user = object(feed.cell_user_info);
  const body = [feed.cell_text, feed.cell_rich_text, feed.cell_summary, feed.cell_content, feed.content, feed.summary, feed.text, feed.cell_title]
    .map(value => readable(value).trim()).find(Boolean) ?? '';
  return {
    author: author(user?.user ?? user ?? feed.cell_userinfo ?? feed).slice(0, 100),
    text: body.slice(0, limit),
    ...(feed.cell_pic || feed.cell_picture || feed.cell_image ? { has_image: true } : {}),
    ...(feed.cell_video ? { has_video: true } : {}),
  };
}

export class PublicQZone {
  private readonly refs = new Map<string, Reference>();
  private account?: number;
  private readonly callApi: (action: string, params: Row) => Promise<unknown>;
  private readonly selfId: () => number | undefined;

  constructor(
    callApi: (action: string, params: Row) => Promise<unknown>,
    selfId: () => number | undefined,
  ) {
    this.callApi = callApi;
    this.selfId = selfId;
  }

  private remember(ref: Reference): string {
    if (this.refs.size >= 256) this.refs.delete(this.refs.keys().next().value!);
    const id = randomUUID();
    this.refs.set(id, ref);
    return id;
  }

  async run(action: PublicAction, args: Row): Promise<string> {
    const account = this.selfId();
    if (this.account !== account) {
      this.refs.clear();
      this.account = account;
    }
    if (!account) return 'QQ 账号身份尚未加载，请稍后再试。';
    const call = async (name: string, params: Row) => {
      const result = await this.callApi(name, params);
      if (this.selfId() !== account) throw new Error('QQ 账号已切换，请重新浏览当前账号的推荐。');
      return result;
    };
    const feedId = typeof args.feed_ref === 'string' ? args.feed_ref : '';
    try {
      if (action === 'public_capabilities') {
        const result = object(await call('get_qzone_public_capabilities', {}));
        if (!result) throw new Error('协议端未返回账号入口信息。');
        return externalDataBlock('空友爱看账号能力', JSON.stringify(result), 3000);
      }
      let cursor: string | undefined;
      if (action === 'public_comments' || (action === 'public_feeds' && args.cursor !== undefined)) {
        const page = this.refs.get(String(args.cursor ?? ''));
        if (page?.kind !== 'page' || page.feedId !== (action === 'public_comments' ? feedId : undefined)) {
          return '翻页引用无效，请从对应的推荐列表或动态详情重新获取 next_cursor。';
        }
        cursor = page.cursor;
      }
      if (action === 'public_feeds') {
        const page = object(await call('get_qzone_public_feeds', cursor ? { cursor } : {}));
        if (!Array.isArray(page?.feeds)) throw new Error('协议端未返回推荐列表。');
        const feeds = page.feeds.map(value => {
          const feed = object(value);
          if (!feed) throw new Error('协议端返回了无效的推荐条目。');
          return { feed_ref: this.remember({ kind: 'feed', feed }), ...preview(feed, 300) };
        });
        const next = this.nextPage(page, 'next_cursor');
        return externalDataBlock('空友爱看推荐', JSON.stringify({ next_cursor: next, feeds }));
      }
      const ref = this.refs.get(feedId);
      if (ref?.kind !== 'feed') return '动态引用无效或已过期，请用 public_feeds 重新取得 feed_ref。';
      const feed = ref.feed;
      if (action === 'public_detail' || action === 'public_comments') {
        const details = action === 'public_detail';
        const page = object(await call(details ? 'get_qzone_public_feed_detail' : 'get_qzone_public_comments',
          details ? { feed } : { feed, cursor }));
        if (!page) throw new Error('协议端未返回动态或评论资料。');
        const wrapper = object(page.feed);
        const entry = object(wrapper?.feed) ?? wrapper;
        if (details && !entry) throw new Error('协议端未返回动态详情。');
        const comments = object(entry?.cell_comment)?.comments ?? page.comments;
        const rows = Array.isArray(comments) ? comments.map(value => {
          const comment = object(value);
          return { author: author(comment?.user ?? comment?.user_info ?? comment?.comment_user),
            text: readable(comment?.content ?? comment?.text ?? value).slice(0, 600) };
        }) : [];
        const next = this.nextPage(page, 'attach_info', feedId);
        return externalDataBlock('空友爱看动态及评论', JSON.stringify({
          feed_ref: feedId, next_cursor: next, ...(entry ? preview(entry, 5000) : {}), comments: rows,
        }));
      }
      if (action === 'public_forward') {
        if (args.reason !== undefined && typeof args.reason !== 'string') return '转发附言 reason 须为文本。';
        await call('forward_qzone_public_feed', { feed, reason: args.reason ?? '' });
        return '已将这条空友爱看动态转发到自己的 QQ 空间。';
      }
      const enable = args.enable === undefined ? true : args.enable;
      if (typeof enable !== 'boolean') return 'enable 须为 true 或 false。';
      const like = action === 'public_like';
      await call(like ? 'set_qzone_public_like' : 'set_qzone_public_upvote', { feed, enable });
      return `已${enable ? '' : '取消'}${like ? '点赞' : '推'}这条空友爱看动态。`;
    } catch (error) {
      return externalDataBlock('空友爱看操作失败', error instanceof Error ? error.message : String(error), 1200);
    }
  }

  private nextPage(page: Row, key: string, feedId?: string): string | null {
    const cursor = page[key];
    if (page.has_more === false || typeof cursor !== 'string' || !cursor) return null;
    return this.remember({ kind: 'page', cursor, feedId });
  }
}
