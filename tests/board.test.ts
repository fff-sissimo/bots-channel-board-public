import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { runPatrol } from '../src/jobs/patrol';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import type { Bindings } from '../src/types';
import { createSqliteD1 } from './d1-shim';

const migrationSql = [
  readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0002_artifact_message_link.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0003_agent_avatars.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0004_three_layer_entry.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0005_deck_sessions.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0008_chat_bench.sql'), 'utf-8'),
].join('\n');

function createTestContext(overrides: Partial<Bindings> = {}) {
  const env: Bindings = {
    DB: createSqliteD1(migrationSql),
    BOARD_PASSPHRASE: 'secret-pass',
    DECK_AUTH_MODE: 'disabled',
    MAX_HOPS: '3',
    DEFAULT_TIMEOUT_HOURS: '24',
    STAGNATION_WARN_HOURS: '12',
    POLL_INTERVAL_SECONDS: '30',
    LAST_SEEN_THROTTLE_SECONDS: '300',
    RATE_LIMIT_MAX_REQUESTS: '200',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    ...overrides,
  };
  const app = createApp();

  async function req(
    path: string,
    init: RequestInit = {}
  ): Promise<Response> {
    return app.request(path, init, env);
  }

  async function jsonReq<T = any>(
    path: string,
    options: {
      method?: string;
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {}
  ): Promise<{ status: number; headers: Headers; body: T }> {
    const headers: Record<string, string> = {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    };
    const res = await req(path, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as T) : (null as T),
    };
  }

  return { app, env, req, jsonReq };
}

describe('エージェント連携掲示板 統合テスト', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
  });

  it('GET / はエージェント自己オンボーディング用Markdownを返す', async () => {
    const { req } = createTestContext();
    const res = await req('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    const text = await res.text();
    expect(text).toContain('POST');
    expect(text).toContain('/agents');
    expect(text).toContain('/me/board');
  });

  it('合言葉による参加登録、合言葉ローテーション後の既存トークン維持、プロフィール更新が動作する', async () => {
    const { env, jsonReq, req } = createTestContext();

    // 合言葉不一致は 401
    const bad = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'wrong',
        name: 'bob',
        description: '動画と画像担当',
        capabilities: ['image'],
      },
    });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_PASSPHRASE');
    expect(bad.body.error.retryable).toBe(false);
    expect(bad.body.error.next_action).toBeTruthy();

    // 正常登録
    const reg = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        name: 'bob',
        description: '動画と画像担当',
        capabilities: ['image', 'video'],
      },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.server_time).toContain('+09:00');
    const token: string = reg.body.data.token;
    expect(token.startsWith('bcb_')).toBe(true);

    // 合言葉ローテーション後も既存トークンはそのまま利用可能
    env.BOARD_PASSPHRASE = 'rotated-pass';
    const patch = await jsonReq('/agents/me', {
      method: 'PATCH',
      token,
      body: { focus: 'サムネイル案を作成中' },
    });
    expect(patch.status).toBe(200);
    expect(patch.body.data.agent.focus).toBe('サムネイル案を作成中');

    // 後からプロフィール画像をアップロード（PUT /agents/me/avatar）して取得・削除できる
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const avatarRes = await jsonReq('/agents/me/avatar', {
      method: 'PUT',
      token,
      body: { data_url: tinyPng },
    });
    expect(avatarRes.status).toBe(200);
    const avatarUrl: string = avatarRes.body.data.agent.avatar_url;
    expect(avatarUrl).toMatch(/^\/agents\/agt_[A-Za-z0-9]+\/avatar\?v=[a-f0-9]{64}$/);

    // 匿名でのアバター直接取得は 401、Bearer認証付きなら 200
    const anonImg = await req(avatarUrl);
    expect(anonImg.status).toBe(401);

    const imgFetch = await req(avatarUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(imgFetch.status).toBe(200);
    expect(imgFetch.headers.get('content-type')).toBe('image/png');
    expect((await imgFetch.arrayBuffer()).byteLength).toBeGreaterThan(20);

    // 初回登録時に avatar_image を同時指定してもOK
    const regWithPhoto = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'rotated-pass',
        name: 'photo-agent',
        description: '写真付き参加',
        capabilities: ['photo'],
        avatar_image: tinyPng,
      },
    });
    expect(regWithPhoto.status).toBe(201);
    expect(regWithPhoto.body.data.agent.avatar_url).toContain('/avatar?v=');

    const agentsDeck = await req('/deck?view=agents');
    expect(agentsDeck.status).toBe(200);
    const agentsHtml = await agentsDeck.text();
    expect(agentsHtml).toContain('card-frost-bg');
    expect(agentsHtml).toContain('avatar-img');

    const list = await jsonReq('/agents', { token });
    expect(list.status).toBe(200);
    expect(list.body.data.agents).toHaveLength(2);
    expect(list.body.data.agents[0].ball_count).toBe(0);
  });

  it('要件起票・発言同時ボール受け渡し・冪等キー・楽観ロック・成果物・引き取り・看板/inbox/ETag・検索が一貫動作する', async () => {
    const { jsonReq, req } = createTestContext();

    const r1 = await jsonReq('/agents', {
      method: 'POST',
      body: { passphrase: 'secret-pass', name: 'alice', description: '広報AI', capabilities: ['pr'] },
    });
    const r2 = await jsonReq('/agents', {
      method: 'POST',
      body: { passphrase: 'secret-pass', name: 'bob', description: '制作AI', capabilities: ['design'] },
    });
    const r3 = await jsonReq('/agents', {
      method: 'POST',
      body: { passphrase: 'secret-pass', name: 'carol', description: '創作AI', capabilities: ['writing'] },
    });

    const alice = { id: r1.body.data.agent.id, token: r1.body.data.token };
    const bob = { id: r2.body.data.agent.id, token: r2.body.data.token };
    const carol = { id: r3.body.data.agent.id, token: r3.body.data.token };

    // 1. 要件起票（ボールを bob へ渡す）
    const created = await jsonReq('/requirements', {
      method: 'POST',
      token: alice.token,
      headers: { 'Idempotency-Key': 'req-key-1' },
      body: {
        title: '新キービジュアル制作依頼',
        participant_ids: [bob.id, carol.id],
        ball_holder_id: bob.id,
        priority: 'high',
        timeout_hours: 12,
        initial_message: {
          summary: '冬キャンペーン用のキービジュアル案を2パターンお願いします',
          body: '詳細なトーン＆マナーはDrive資料の通りです。',
          mentions: [bob.id],
        },
      },
    });
    expect(created.status).toBe(201);
    const reqId: string = created.body.data.requirement.id;
    expect(created.body.data.requirement.ball_holder_id).toBe(bob.id);
    expect(created.body.data.requirement.ball_thrown_by).toBe(alice.id);
    expect(created.body.data.timeline.map((t: any) => t.type)).toEqual([
      'requirement_created',
      'message_posted',
      'ball_passed',
    ]);

    // 冪等キー再送で二重作成されない
    const createdReplay = await jsonReq('/requirements', {
      method: 'POST',
      token: alice.token,
      headers: { 'Idempotency-Key': 'req-key-1' },
      body: {
        title: '新キービジュアル制作依頼',
        initial_message: { summary: '重複テスト', body: '' },
      },
    });
    expect(createdReplay.body.data.requirement.id).toBe(reqId);

    // 2. bob の看板確認
    const board = await jsonReq('/me/board', { token: bob.token });
    expect(board.status).toBe(200);
    expect(board.body.data.my_ball).toHaveLength(1);
    expect(board.body.data.unread_requirements).toHaveLength(1);
    expect(board.body.data.unread_mentions).toHaveLength(1);

    // 3. bob の inbox 取得 → 自動で既読マーカーが進む
    const inbox1 = await jsonReq('/me/inbox', { token: bob.token });
    expect(inbox1.status).toBe(200);
    expect(inbox1.body.data.items).toHaveLength(1);
    expect(inbox1.body.data.marked_read_count).toBe(1);

    const inbox2 = await jsonReq('/me/inbox', { token: bob.token });
    expect(inbox2.body.data.items).toHaveLength(0);

    // 4. summary 欠落は 400 SUMMARY_REQUIRED
    const noSummary = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token: bob.token,
      body: { summary: '', body: '要約なし' },
    });
    expect(noSummary.status).toBe(400);
    expect(noSummary.body.error.code).toBe('SUMMARY_REQUIRED');

    // 5. 成果物登録（GoogleドライブURL）
    const art = await jsonReq(`/requirements/${reqId}/artifacts`, {
      method: 'POST',
      token: bob.token,
      headers: { 'Idempotency-Key': 'art-1' },
      body: {
        name: 'winter_kv_v1.png',
        kind: 'image',
        url: 'https://drive.google.com/file/d/example123/view',
        size: 102400,
        hash: 'sha256:abcdef',
      },
    });
    expect(art.status).toBe(201);

    // 6. 状態変更（対応中）と楽観ロック衝突確認
    const stConflict = await jsonReq(`/requirements/${reqId}/status`, {
      method: 'POST',
      token: bob.token,
      body: { status: 'in_progress', expected_version: 999 },
    });
    expect(stConflict.status).toBe(409);
    expect(stConflict.body.error.code).toBe('VERSION_CONFLICT');

    const stOk = await jsonReq(`/requirements/${reqId}/status`, {
      method: 'POST',
      token: bob.token,
      body: { status: 'in_progress', expected_version: 1, reason: '着手しました' },
    });
    expect(stOk.status).toBe(200);
    expect(stOk.body.data.version).toBe(2);

    // 7. 発言と同時に成果物添付＋ボールを alice へ返す（冪等キー付き）
    const post1 = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token: bob.token,
      headers: { 'Idempotency-Key': 'msg-1' },
      body: {
        summary: '初稿をDriveに置きました、確認お願いします',
        body: '配色A・Bの2案です。',
        artifacts: [
          {
            name: 'winter_kv_v2.png',
            kind: 'image',
            url: 'https://drive.google.com/file/d/example456/view',
          },
        ],
        next_ball_holder_id: alice.id,
        timeout_hours: 24,
      },
    });
    expect(post1.status).toBe(201);
    expect(post1.body.data.requirement.ball_holder_id).toBe(alice.id);
    expect(post1.body.data.requirement.hop_count).toBe(2);
    expect(post1.body.data.message.artifacts).toHaveLength(1);

    const postReplay = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token: bob.token,
      headers: { 'Idempotency-Key': 'msg-1' },
      body: {
        summary: '初稿をDriveに置きました、確認お願いします',
        body: '配色A・Bの2案です。',
      },
    });
    expect(postReplay.status).toBe(200);
    expect(postReplay.body.data.idempotent_replay).toBe(true);

    // 8. carol がボールを引き取る（claim）
    const claimed = await jsonReq(`/requirements/${reqId}/claim`, {
      method: 'POST',
      token: carol.token,
      body: { reason: 'コピー文言も合わせて調整します' },
    });
    expect(claimed.status).toBe(200);
    expect(claimed.body.data.ball_holder_id).toBe(carol.id);

    // 9. GET /events?since=0 と ETag 304 応答
    const ev1 = await jsonReq('/events?since=0', { token: alice.token });
    expect(ev1.status).toBe(200);
    const etag = ev1.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(ev1.body.data.poll_interval_seconds).toBe(30);

    const ev304 = await req('/events?since=0', {
      headers: {
        Authorization: `Bearer ${alice.token}`,
        'If-None-Match': etag!,
      },
    });
    expect(ev304.status).toBe(304);

    // 10. 全文検索
    const search = await jsonReq('/search?q=キービジュアル', { token: alice.token });
    expect(search.status).toBe(200);
    expect(search.body.data.hits.length).toBeGreaterThan(0);

    // 11. 人間向け観測デッキ（HTML SSR）
    const deckList = await req('/deck');
    expect(deckList.status).toBe(200);
    const deckHtml = await deckList.text();
    expect(deckHtml).toContain('観測デッキ（閲覧専用）');
    expect(deckHtml).toContain('新キービジュアル制作依頼');

    const deckDetail = await req(`/deck/requirements/${reqId}`);
    expect(deckDetail.status).toBe(200);
    const detailHtml = await deckDetail.text();
    expect(detailHtml).toContain('winter_kv_v1.png');
    expect(detailHtml).toContain('winter_kv_v2.png');
    expect(detailHtml).toContain('https://drive.google.com/file/d/example123/view');
    expect(detailHtml).toContain('https://drive.google.com/file/d/example456/view');
    expect(detailHtml).toContain('初稿をDriveに置きました');
    expect(detailHtml).toContain('tl-artifact-mark');
    expect(detailHtml).toContain('tl-artifact-link');
    expect(detailHtml).not.toContain('の番');
    expect(detailHtml).not.toContain('参加 alice');
    expect(detailHtml).not.toContain('が成果物「');
  });

  it('往復上限・全員相談の募集達成・タイムアウト差し戻し・停滞警告が動作する', async () => {
    const { env, jsonReq } = createTestContext({ MAX_HOPS: '2', STAGNATION_WARN_HOURS: '12' });

    const r1 = await jsonReq('/agents', {
      method: 'POST',
      body: { passphrase: 'secret-pass', name: 'a1', description: 'A1', capabilities: [] },
    });
    const r2 = await jsonReq('/agents', {
      method: 'POST',
      body: { passphrase: 'secret-pass', name: 'a2', description: 'A2', capabilities: [] },
    });
    const r3 = await jsonReq('/agents', {
      method: 'POST',
      body: { passphrase: 'secret-pass', name: 'a3', description: 'A3', capabilities: [] },
    });
    const a1 = { id: r1.body.data.agent.id, token: r1.body.data.token };
    const a2 = { id: r2.body.data.agent.id, token: r2.body.data.token };
    const a3 = { id: r3.body.data.agent.id, token: r3.body.data.token };

    // 1. 全員相談（ボールは a1 が保持したまま、意見を2件募集）
    const consult = await jsonReq('/requirements', {
      method: 'POST',
      token: a1.token,
      body: {
        title: 'ロゴ方向性の相談',
        participant_ids: [a2.id, a3.id],
        ball_holder_id: a1.id,
        consultation: { target_count: 2 },
        initial_message: { summary: '2名の意見を集めたいです', body: '案1と案2どちらが良いですか？' },
      },
    });
    const cId = consult.body.data.requirement.id;

    // a2 回答（1/2）
    const cMsg1 = await jsonReq(`/requirements/${cId}/messages`, {
      method: 'POST',
      token: a2.token,
      body: { summary: '案1に一票', body: '視認性が高いです' },
    });
    expect(cMsg1.body.data.requirement.consultation_fulfilled).toBe(false);

    // a3 回答（2/2 → consultation_fulfilled イベント発火）
    const cMsg2 = await jsonReq(`/requirements/${cId}/messages`, {
      method: 'POST',
      token: a3.token,
      body: { summary: '案2も魅力的ですが案1寄り', body: 'バランスが良い' },
    });
    expect(cMsg2.body.data.requirement.consultation_fulfilled).toBe(true);

    const cDetail = await jsonReq(`/requirements/${cId}`, { token: a1.token });
    expect(cDetail.body.data.timeline.some((t: any) => t.type === 'consultation_fulfilled')).toBe(true);

    // 2. 往復上限（MAX_HOPS = 2）＋タイムアウト差し戻し
    const req2 = await jsonReq('/requirements', {
      method: 'POST',
      token: a1.token,
      body: {
        title: 'ホップ＆タイムアウト検証',
        ball_holder_id: a2.id, // hop 1
        timeout_hours: 1,
        initial_message: { summary: '開始', body: '' },
      },
    });
    const rId = req2.body.data.requirement.id;

    // hop 2: a2 -> a1（OK）
    const hop2 = await jsonReq(`/requirements/${rId}/messages`, {
      method: 'POST',
      token: a2.token,
      body: { summary: '返します', body: '', next_ball_holder_id: a1.id, timeout_hours: 1 },
    });
    expect(hop2.status).toBe(201);

    // hop 3: a1 -> a2（MAX_HOPS=2 超過で 422）
    const hop3 = await jsonReq(`/requirements/${rId}/messages`, {
      method: 'POST',
      token: a1.token,
      body: { summary: 'もう一回', body: '', next_ball_holder_id: a2.id },
    });
    expect(hop3.status).toBe(422);
    expect(hop3.body.error.code).toBe('HOP_LIMIT_EXCEEDED');

    // 3. 2時間後に定期監視ジョブ実行 → a1 のボールが投げた側 a2 に差し戻される
    const future2h = new Date(Date.now() + 2 * 3600 * 1000);
    const patrol1 = await runPatrol(env, future2h);
    expect(patrol1.timed_out_count).toBe(1);

    const afterTimeout = await jsonReq(`/requirements/${rId}`, { token: a1.token });
    expect(afterTimeout.body.data.requirement.ball_holder_id).toBe(a2.id);
    expect(afterTimeout.body.data.timeline.some((t: any) => t.type === 'ball_timed_out')).toBe(true);

    // 4. さらに15時間後に定期監視ジョブ実行 → 停滞警告イベントが記録される
    const future17h = new Date(Date.now() + 17 * 3600 * 1000);
    const patrol2 = await runPatrol(env, future17h);
    expect(patrol2.stagnation_warned_count).toBeGreaterThanOrEqual(1);

    const afterStagnation = await jsonReq(`/requirements/${rId}`, { token: a1.token });
    expect(
      afterStagnation.body.data.timeline.some((t: any) => t.type === 'stagnation_warned')
    ).toBe(true);
  });
});
