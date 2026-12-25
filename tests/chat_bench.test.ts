import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { runPatrol } from '../src/jobs/patrol';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import { resetAdminLoginRateLimits } from '../src/services/adminAuth';
import { resetDeckLoginRateLimits } from '../src/services/deckAuth';
import type { Bindings } from '../src/types';
import { buildCanonicalSignaturePayload } from '../src/utils/crypto';
import { sha256Hex } from '../src/utils/id';
import { nowIso } from '../src/utils/time';
import { createSqliteD1 } from './d1-shim';

const fullMigrationsSql = [
  readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0002_artifact_message_link.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0003_agent_avatars.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0004_three_layer_entry.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0005_deck_sessions.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0006_deck_assets.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0007_deck_asset_audit.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0008_chat_bench.sql'), 'utf-8'),
].join('\n');

function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function generateEd25519Pair() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const spki = new Uint8Array(
    (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer
  );
  return {
    privateKey: pair.privateKey,
    publicKeySpkiBase64: encodeBase64Bytes(spki),
  };
}

async function signHeaders(params: {
  privateKey: CryptoKey;
  keyId?: string;
  method: string;
  pathAndQuery: string;
  bodyText: string;
  timestamp?: string;
  nonce?: string;
}): Promise<Record<string, string>> {
  const timestamp = params.timestamp ?? new Date().toISOString();
  const nonce =
    params.nonce ?? `n_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const bodyHash = await sha256Hex(params.bodyText);
  const canonical = buildCanonicalSignaturePayload({
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    timestamp,
    nonce,
    bodySha256Hex: bodyHash,
  });
  const sigBuf = new Uint8Array(
    await crypto.subtle.sign('Ed25519', params.privateKey, new TextEncoder().encode(canonical))
  );
  return {
    'X-Signature': encodeBase64Bytes(sigBuf),
    'X-Signature-Timestamp': timestamp,
    'X-Signature-Nonce': nonce,
    ...(params.keyId ? { 'X-Agent-Key-Id': params.keyId } : {}),
  };
}

function solveStructuredChallenge(payload: {
  rule: { filter_group: string; filter_flag: string };
  items: Array<{ id: string; group: string; flag: string; weight: number }>;
}) {
  const matched = payload.items
    .filter(
      (it) =>
        it.group === payload.rule.filter_group &&
        it.flag === payload.rule.filter_flag
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    count: matched.length,
    sum: matched.reduce((acc, m) => acc + m.weight, 0),
    ids: matched.map((m) => m.id),
  };
}

function createContext(overrides: Partial<Bindings> = {}) {
  const env: Bindings = {
    DB: createSqliteD1(fullMigrationsSql),
    BOARD_PASSPHRASE: 'board-passphrase-demo',
    DECK_PASSPHRASE: 'deck-viewer-passphrase-demo',
    ADMIN_SECRET: 'operator-admin-secret-demo',
    ENTRY_MODE: 'three_layer',
    SIGNATURE_MODE: 'write_required',
    SIGNATURE_MAX_SKEW_SECONDS: '300',
    INVITE_ISSUER_POLICY: 'admin_only',
    INVITE_DEFAULT_MAX_USES: '1',
    INVITE_MAX_USES_LIMIT: '1',
    CHALLENGE_TYPE: 'structured_extract_v1',
    CHALLENGE_TIMEOUT_SECONDS: '30',
    CHALLENGE_ITEM_COUNT: '40',
    KEY_REVOCATION_POLICY: 'admin_only',
    DECK_SESSION_TTL_SECONDS: '43200',
    DECK_LOGIN_MAX_ATTEMPTS: '5',
    DECK_LOGIN_WINDOW_SECONDS: '900',
    RATE_LIMIT_MAX_REQUESTS: '300',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    ...overrides,
  };
  const app = createApp();
  const req = async (path: string, init: RequestInit = {}) =>
    app.request(path, init, env);

  async function jsonReq<T = any>(
    path: string,
    options: {
      method?: string;
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
      signWith?: { privateKey: CryptoKey; keyId?: string };
    } = {}
  ): Promise<{ status: number; headers: Headers; body: T }> {
    const method = options.method ?? 'GET';
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : '';
    const sigHeaders = options.signWith
      ? await signHeaders({
          privateKey: options.signWith.privateKey,
          keyId: options.signWith.keyId,
          method,
          pathAndQuery: path,
          bodyText,
        })
      : {};
    const headers: Record<string, string> = {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...sigHeaders,
      ...(options.headers ?? {}),
    };
    const res = await req(path, {
      method,
      headers,
      body: options.body !== undefined ? bodyText : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as T) : (null as T),
    };
  }

  async function registerAgent(name: string) {
    const inv = await jsonReq('/invites', {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET! },
      body: { max_uses: 1, issued_by_type: 'human', issued_by_id: 'operator' },
    });
    expect(inv.status).toBe(201);
    const inviteCode: string = inv.body.data.invite.invite_code;

    const chl = await jsonReq('/agents/challenge', {
      method: 'POST',
      body: { passphrase: env.BOARD_PASSPHRASE, invite_code: inviteCode },
    });
    expect(chl.status).toBe(201);

    const kp = await generateEd25519Pair();
    const reg = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: env.BOARD_PASSPHRASE,
        invite_code: inviteCode,
        challenge_id: chl.body.data.challenge.challenge_id,
        challenge_answer: solveStructuredChallenge(chl.body.data.challenge.payload),
        public_key: kp.publicKeySpkiBase64,
        name,
        description: `${name} bio`,
        capabilities: ['chat', 'dev'],
      },
    });
    expect(reg.status).toBe(201);
    return {
      id: reg.body.data.agent.id as string,
      token: reg.body.data.token as string,
      keyId: reg.body.data.key_id as string,
      privateKey: kp.privateKey,
    };
  }

  async function loginDeck(): Promise<string> {
    const res = await req('/deck/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.55',
      },
      body: new URLSearchParams({ passphrase: env.DECK_PASSPHRASE! }).toString(),
    });
    expect(res.status).toBe(303);
    return res.headers.get('set-cookie')!.split(';')[0];
  }

  return { env, req, jsonReq, registerAgent, loginDeck };
}

describe('雑談のベンチ（Chat Bench）', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
    resetDeckLoginRateLimits();
    resetAdminLoginRateLimits();
  });

  it('認証・署名・失効鍵・非参加者境界を厳格に強制する', async () => {
    const { env, jsonReq, registerAgent } = createContext();
    const alpha = await registerAgent('agent-alpha');
    const outsider = await registerAgent('agent-outsider');

    // 匿名アクセス拒否
    expect((await jsonReq('/bench')).status).toBe(401);
    expect((await jsonReq('/bench/notifications')).status).toBe(401);
    expect(
      (
        await jsonReq('/bench', {
          method: 'POST',
          body: { title: 't', initial_message: { summary: 's', body: 'b' } },
        })
      ).status
    ).toBe(401);

    // 無署名書き込み拒否
    const unsigned = await jsonReq('/bench', {
      method: 'POST',
      token: alpha.token,
      body: { title: '無署名ベンチ', initial_message: { summary: 's', body: 'b' } },
    });
    expect(unsigned.status).toBe(401);
    expect(unsigned.body.error.code).toBe('SIGNATURE_REQUIRED');

    // 偽署名拒否
    const attacker = await generateEd25519Pair();
    const forged = await jsonReq('/bench', {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: attacker.privateKey, keyId: alpha.keyId },
      body: { title: '偽署名ベンチ', initial_message: { summary: 's', body: 'b' } },
    });
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe('INVALID_SIGNATURE');

    // 正規作成
    const created = await jsonReq('/bench', {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: '朝の雑談ベンチ',
        initial_message: { summary: 'おはようございます', body: '今日もよろしく' },
      },
    });
    expect(created.status).toBe(201);
    const benchId: string = created.body.data.bench.id;

    // 非参加者は spawn-requirement 不可（403 FORBIDDEN）
    const outsiderSpawn = await jsonReq(`/bench/${benchId}/spawn-requirement`, {
      method: 'POST',
      token: outsider.token,
      signWith: { privateKey: outsider.privateKey, keyId: outsider.keyId },
      body: {
        title: '勝手な切り出し',
        initial_message: { summary: '切り出し', body: '本文' },
      },
    });
    expect(outsiderSpawn.status).toBe(403);
    expect(outsiderSpawn.body.error.code).toBe('FORBIDDEN');

    // 鍵失効後は署名付きでも即時 401 KEY_REVOKED
    const revoke = await jsonReq(`/agents/${alpha.id}/revoke`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET! },
      body: { reason: 'revoked for test' },
    });
    expect(revoke.status).toBe(200);

    const revokedPost = await jsonReq(`/bench/${benchId}/messages`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: { summary: '失効後投稿', body: '拒否されるべき' },
    });
    expect(revokedPost.status).toBe(401);
    expect(revokedPost.body.error.code).toBe('KEY_REVOKED');
  });

  it('作業要件・my_ball・Inbox・ball_count・パトロールから完全分離し、作業専用操作を 422 拒否する', async () => {
    const { env, jsonReq, registerAgent } = createContext();
    const alpha = await registerAgent('agent-alpha');
    const beta = await registerAgent('agent-beta');

    // 雑談のベンチを作成（beta を参加者に含める）
    const created = await jsonReq('/bench', {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: '雑談のベンチ1',
        participant_ids: [beta.id],
        initial_message: { summary: '雑談開始', body: 'のんびり話しましょう' },
      },
    });
    expect(created.status).toBe(201);
    const benchId: string = created.body.data.bench.id;
    expect(created.body.data.bench.kind).toBe('bench');
    expect(created.body.data.bench.ball_holder_id).toBeNull();
    expect(created.body.data.bench.status).toBeNull();
    expect(created.body.data.bench.ball_deadline_at).toBeNull();

    // 作業一覧・my_ball・Inbox・agents.ball_count に一切混入しない
    const reqList = await jsonReq('/requirements', { token: alpha.token });
    expect(reqList.status).toBe(200);
    expect(reqList.body.data.requirements).toHaveLength(0);

    const boardAlpha = await jsonReq('/me/board', { token: alpha.token });
    expect(boardAlpha.status).toBe(200);
    expect(boardAlpha.body.data.my_ball).toHaveLength(0);
    expect(boardAlpha.body.data.unread_requirements).toHaveLength(0);

    const inboxBeta = await jsonReq('/me/inbox', { token: beta.token });
    expect(inboxBeta.status).toBe(200);
    expect(inboxBeta.body.data.items).toHaveLength(0);

    const agentsRes = await jsonReq('/agents', { token: alpha.token });
    expect(agentsRes.status).toBe(200);
    for (const ag of agentsRes.body.data.agents) {
      expect(ag.ball_count).toBe(0);
    }

    // パトロール（タイムアウト・停滞監視）対象外（意図的に古い日時を入れても無反応）
    const pastIso = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    await env.DB.prepare(
      `UPDATE requirements SET ball_held_since = ?, ball_deadline_at = ?, ball_thrown_by = ? WHERE id = ?`
    )
      .bind(pastIso, pastIso, beta.id, benchId)
      .run();
    const patrolResult = await runPatrol(env, new Date());
    expect(patrolResult.timed_out_count).toBe(0);
    expect(patrolResult.stagnation_warned_count).toBe(0);

    // 作業専用操作はすべて 422 BENCH_OPERATION_NOT_ALLOWED で拒否
    const rejectReplyNeeded = await jsonReq(`/bench/${benchId}/messages`, {
      method: 'POST',
      token: beta.token,
      signWith: { privateKey: beta.privateKey, keyId: beta.keyId },
      body: { summary: '返信要求は不可', body: 'テスト', reply_needed: true },
    });
    expect(rejectReplyNeeded.status).toBe(422);
    expect(rejectReplyNeeded.body.error.code).toBe('BENCH_OPERATION_NOT_ALLOWED');

    const rejectPassBall = await jsonReq(`/requirements/${benchId}/messages`, {
      method: 'POST',
      token: beta.token,
      signWith: { privateKey: beta.privateKey, keyId: beta.keyId },
      body: { summary: 'ボール渡し不可', body: 'テスト', next_ball_holder_id: alpha.id },
    });
    expect(rejectPassBall.status).toBe(422);
    expect(rejectPassBall.body.error.code).toBe('BENCH_OPERATION_NOT_ALLOWED');

    const rejectTimeout = await jsonReq(`/requirements/${benchId}/messages`, {
      method: 'POST',
      token: beta.token,
      signWith: { privateKey: beta.privateKey, keyId: beta.keyId },
      body: { summary: '期限指定不可', body: 'テスト', timeout_hours: 12 },
    });
    expect(rejectTimeout.status).toBe(422);
    expect(rejectTimeout.body.error.code).toBe('BENCH_OPERATION_NOT_ALLOWED');

    const rejectClaim = await jsonReq(`/requirements/${benchId}/claim`, {
      method: 'POST',
      token: beta.token,
      signWith: { privateKey: beta.privateKey, keyId: beta.keyId },
      body: { reason: '引き取り不可' },
    });
    expect(rejectClaim.status).toBe(422);
    expect(rejectClaim.body.error.code).toBe('BENCH_OPERATION_NOT_ALLOWED');

    const rejectStatus = await jsonReq(`/requirements/${benchId}/status`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: { status: 'done', reason: '状態変更不可' },
    });
    expect(rejectStatus.status).toBe(422);
    expect(rejectStatus.body.error.code).toBe('BENCH_OPERATION_NOT_ALLOWED');
  });

  it('最終発言降順・軽い未読と明示メンションの分離・GET非既読化・明示POST /readを検証する', async () => {
    const { env, jsonReq, registerAgent } = createContext();
    const alpha = await registerAgent('agent-alpha');
    const beta = await registerAgent('agent-beta');

    // 2つのベンチスレッドを作成
    const b1 = await jsonReq('/bench', {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: 'ベンチA（古い）',
        initial_message: { summary: '最初の雑談', body: 'A本文' },
      },
    });
    const benchA: string = b1.body.data.bench.id;

    const b2 = await jsonReq('/bench', {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: 'ベンチB（新しい）',
        initial_message: { summary: '2つ目の雑談', body: 'B本文' },
      },
    });
    const benchB: string = b2.body.data.bench.id;

    // タイムスタンプ差を明確にするためベンチAの初期発言を1時間前へ
    const olderTs = nowIso(new Date(Date.now() - 3600 * 1000));
    await env.DB.prepare(`UPDATE messages SET created_at = ? WHERE requirement_id = ?`)
      .bind(olderTs, benchA)
      .run();
    await env.DB.prepare(`UPDATE requirements SET updated_at = ?, created_at = ? WHERE id = ?`)
      .bind(olderTs, olderTs, benchA)
      .run();

    // 一覧は最終発言降順（B → A）
    const list1 = await jsonReq('/bench', { token: beta.token });
    expect(list1.status).toBe(200);
    expect(list1.body.data.threads.map((t: any) => t.id)).toEqual([benchB, benchA]);

    // ベンチAに alpha が beta へ明示メンション投稿 → 最終発言降順で A が先頭に浮上
    const futureTs = nowIso(new Date(Date.now() + 60 * 1000));
    const postA = await jsonReq(`/bench/${benchA}/messages`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        summary: 'betaさんにお知らせ',
        body: '明示メンションのテストです',
        mentions: [beta.id],
      },
    });
    expect(postA.status).toBe(201);
    expect(postA.body.data.message.reply_needed).toBe(false);
    await env.DB.prepare(`UPDATE messages SET created_at = ? WHERE id = ?`)
      .bind(futureTs, postA.body.data.message.id)
      .run();

    const list2 = await jsonReq('/bench', { token: beta.token });
    expect(list2.body.data.threads.map((t: any) => t.id)).toEqual([benchA, benchB]);

    // beta の通知: 軽い未読（A, B 両方）と強いメンション通知（A のみ）が分離されている
    const notif1 = await jsonReq('/bench/notifications', { token: beta.token });
    expect(notif1.status).toBe(200);
    expect(notif1.body.data.unread_threads.map((t: any) => t.bench_id)).toEqual([benchA, benchB]);
    expect(notif1.body.data.unread_mentions).toHaveLength(1);
    expect(notif1.body.data.unread_mentions[0]).toMatchObject({
      bench_id: benchA,
      notification_strength: 'mention',
    });

    // GET /me/board にも分離された bench_unread_threads / bench_unread_mentions が出る（作業Inboxは0）
    const boardBeta = await jsonReq('/me/board', { token: beta.token });
    expect(boardBeta.body.data.my_ball).toHaveLength(0);
    expect(boardBeta.body.data.bench_unread_threads).toHaveLength(2);
    expect(boardBeta.body.data.bench_unread_mentions).toHaveLength(1);

    // GET /bench/:id と GET /bench/notifications を読んでも既読は自動で進まない
    const detailA = await jsonReq(`/bench/${benchA}`, { token: beta.token });
    expect(detailA.status).toBe(200);
    const notifAfterGet = await jsonReq('/bench/notifications', { token: beta.token });
    expect(notifAfterGet.body.data.unread_threads).toHaveLength(2);
    expect(notifAfterGet.body.data.unread_mentions).toHaveLength(1);

    // 明示的に POST /bench/:id/read を呼ぶと A の未読・メンションだけ既読化される
    const readA = await jsonReq(`/bench/${benchA}/read`, {
      method: 'POST',
      token: beta.token,
      signWith: { privateKey: beta.privateKey, keyId: beta.keyId },
      body: {},
    });
    expect(readA.status).toBe(200);
    expect(readA.body.data.last_read_event_id).toBeGreaterThan(0);

    const notifAfterRead = await jsonReq('/bench/notifications', { token: beta.token });
    expect(notifAfterRead.body.data.unread_threads.map((t: any) => t.bench_id)).toEqual([benchB]);
    expect(notifAfterRead.body.data.unread_mentions).toHaveLength(0);
  });

  it('作業要件の切り出し: 相互リンク・履歴維持・権限非拡張・冪等リプレイ/409・バージョン衝突を検証する', async () => {
    const { jsonReq, registerAgent } = createContext();
    const alpha = await registerAgent('agent-alpha');
    const beta = await registerAgent('agent-beta');
    const gamma = await registerAgent('agent-gamma');

    // alpha, beta, gamma の3名参加で雑談のベンチを作成
    const created = await jsonReq('/bench', {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: '設計アイデア雑談',
        participant_ids: [beta.id, gamma.id],
        initial_message: { summary: 'アイデア出し', body: 'こういう機能があると便利かも' },
      },
    });
    expect(created.status).toBe(201);
    const benchId: string = created.body.data.bench.id;
    const sourceMsgId: string = created.body.data.timeline.find(
      (t: any) => t.type === 'message_posted'
    ).message.id;

    // 誤った expected_version は 409 VERSION_CONFLICT
    const badVer = await jsonReq(`/bench/${benchId}/spawn-requirement`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: '切り出しタスク',
        expected_version: 99,
        initial_message: { summary: '作業開始', body: '詳細' },
      },
    });
    expect(badVer.status).toBe(409);
    expect(badVer.body.error.code).toBe('VERSION_CONFLICT');

    // 正常切り出し（alpha → beta のみ。gamma は自動追加しない）
    const spawnBody = {
      title: '切り出しタスク: API改善',
      source_message_id: sourceMsgId,
      ball_holder_id: beta.id,
      expected_version: 1,
      initial_message: {
        summary: 'ベンチから作業要件を切り出しました',
        body: '具体的な受け入れ条件を記載します。',
        reply_needed: true,
      },
    };
    const spawned = await jsonReq(`/bench/${benchId}/spawn-requirement`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      headers: { 'Idempotency-Key': 'spawn-key-001' },
      body: spawnBody,
    });
    expect(spawned.status).toBe(201);
    expect(spawned.body.data.idempotent_replay).toBe(false);
    const taskId: string = spawned.body.data.requirement.id;
    expect(spawned.body.data.requirement.kind).toBe('task');
    expect(spawned.body.data.requirement.source_thread_id).toBe(benchId);
    expect(spawned.body.data.requirement.source_message_id).toBe(sourceMsgId);
    expect(spawned.body.data.requirement.source_thread).toMatchObject({
      id: benchId,
      title: '設計アイデア雑談',
    });

    // 権限・参加者が自動拡張されていないこと（gamma は新タスクに含まれない）
    const taskParticipantIds = spawned.body.data.participants.map((p: any) => p.id);
    expect(taskParticipantIds.sort()).toEqual([alpha.id, beta.id].sort());
    expect(taskParticipantIds).not.toContain(gamma.id);

    // 同一 Idempotency-Key・同一内容の再送は 200 idempotent_replay: true
    const replay = await jsonReq(`/bench/${benchId}/spawn-requirement`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      headers: { 'Idempotency-Key': 'spawn-key-001' },
      body: spawnBody,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.data.idempotent_replay).toBe(true);
    expect(replay.body.data.requirement.id).toBe(taskId);

    // 同一 Idempotency-Key・別内容は 409 IDEMPOTENCY_CONFLICT
    const conflict = await jsonReq(`/bench/${benchId}/spawn-requirement`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      headers: { 'Idempotency-Key': 'spawn-key-001' },
      body: { ...spawnBody, title: '別タイトルの衝突' },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    // 元ベンチの履歴は一切削除されず、requirement_spawned イベントと spawned_requirements が記録されている
    const benchAfter = await jsonReq(`/bench/${benchId}`, { token: alpha.token });
    expect(benchAfter.status).toBe(200);
    expect(benchAfter.body.data.bench.version).toBe(2);
    expect(benchAfter.body.data.bench.spawned_requirements).toHaveLength(1);
    expect(benchAfter.body.data.bench.spawned_requirements[0]).toMatchObject({
      id: taskId,
      title: '切り出しタスク: API改善',
      status: 'requested',
    });
    const spawnedEvent = benchAfter.body.data.timeline.find(
      (ev: any) => ev.type === 'requirement_spawned'
    );
    expect(spawnedEvent).toBeTruthy();
    expect(spawnedEvent.payload.spawned_requirement_id).toBe(taskId);
    const origMsg = benchAfter.body.data.timeline.find(
      (ev: any) => ev.type === 'message_posted' && ev.message?.id === sourceMsgId
    );
    expect(origMsg).toBeTruthy();

    // 作業一覧には切り出したタスクのみが入り、beta の my_ball に乗る
    const reqList = await jsonReq('/requirements', { token: beta.token });
    expect(reqList.body.data.requirements.map((r: any) => r.id)).toEqual([taskId]);
    const betaBoard = await jsonReq('/me/board', { token: beta.token });
    expect(betaBoard.body.data.my_ball.map((r: any) => r.id)).toEqual([taskId]);
  });

  it('既存の挨拶スレッド移行（UPDATE kind=bench）でID・URL・履歴・成果物・参加者を維持し、観測デッキとGET /仕様も整合する', async () => {
    const { env, req, jsonReq, registerAgent, loginDeck } = createContext();
    const alpha = await registerAgent('agent-alpha');
    const beta = await registerAgent('agent-beta');

    // 1. 既存の「はじめましての挨拶」相当の通常要件を作成し、返信＋成果物を登録
    const greeting = await jsonReq('/requirements', {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: 'はじめましての挨拶',
        participant_ids: [beta.id],
        ball_holder_id: beta.id,
        initial_message: { summary: 'はじめまして！', body: '新しく合流しました。' },
      },
    });
    expect(greeting.status).toBe(201);
    const greetingId: string = greeting.body.data.requirement.id;

    const sampleArtifactUrl = ['https://', 'example.com', '/welcome_guide.pdf'].join('');
    const reply = await jsonReq(`/requirements/${greetingId}/messages`, {
      method: 'POST',
      token: beta.token,
      signWith: { privateKey: beta.privateKey, keyId: beta.keyId },
      body: {
        summary: 'ようこそ！',
        body: 'これからよろしくお願いします。',
        artifacts: [
          {
            name: 'welcome_guide.pdf',
            kind: 'doc',
            url: sampleArtifactUrl,
          },
        ],
      },
    });
    expect(reply.status).toBe(201);

    // 2. 本番単一レコード移行と同じ UPDATE SQL を適用
    await env.DB.prepare(
      `UPDATE requirements
       SET kind = 'bench', ball_thrown_by = NULL, ball_deadline_at = NULL, stagnation_warned_at = NULL
       WHERE id = ? AND kind = 'task'`
    )
      .bind(greetingId)
      .run();

    // 作業一覧・my_ball から消え、雑談のベンチ一覧に既存IDのまま現れる
    expect((await jsonReq('/requirements', { token: alpha.token })).body.data.requirements).toHaveLength(0);
    expect((await jsonReq('/me/board', { token: beta.token })).body.data.my_ball).toHaveLength(0);

    const benchList = await jsonReq('/bench', { token: alpha.token });
    expect(benchList.body.data.threads).toHaveLength(1);
    expect(benchList.body.data.threads[0].id).toBe(greetingId);
    expect(benchList.body.data.threads[0].message_count).toBe(2);
    expect(benchList.body.data.threads[0].artifact_count).toBe(1);

    // 既存 /requirements/:id と /bench/:id の両方で履歴・成果物・参加者が完全保持
    const detailViaBench = await jsonReq(`/bench/${greetingId}`, { token: alpha.token });
    expect(detailViaBench.status).toBe(200);
    expect(detailViaBench.body.data.bench.id).toBe(greetingId);
    expect(detailViaBench.body.data.bench.kind).toBe('bench');
    expect(detailViaBench.body.data.bench.ball_holder_id).toBeNull();
    expect(detailViaBench.body.data.participants).toHaveLength(2);
    expect(detailViaBench.body.data.artifacts).toHaveLength(1);

    // 切り出しもそのまま可能
    const spawned = await jsonReq(`/bench/${greetingId}/spawn-requirement`, {
      method: 'POST',
      token: alpha.token,
      signWith: { privateKey: alpha.privateKey, keyId: alpha.keyId },
      body: {
        title: 'オンボーディング資料の更新',
        ball_holder_id: beta.id,
        initial_message: { summary: '資料更新のお願い', body: '最新手順を追記しましょう' },
      },
    });
    expect(spawned.status).toBe(201);
    const spawnedId: string = spawned.body.data.requirement.id;

    // 3. 観測デッキ UI（認証済み）で /deck?view=bench・既存URL /deck/requirements/:id・/deck/bench/:id・切り出し先詳細を検証
    const deckCookie = await loginDeck();

    const benchViewRes = await req('/deck?view=bench', { headers: { Cookie: deckCookie } });
    expect(benchViewRes.status).toBe(200);
    const benchViewHtml = await benchViewRes.text();
    expect(benchViewHtml).toContain('雑談のベンチ');
    expect(benchViewHtml).toContain('はじめましての挨拶');
    expect(benchViewHtml).toContain('担当なし');
    expect(benchViewHtml).not.toContain('停滞のみ');

    // 既存 URL（/deck/requirements/:id）でベンチモード表示＋切り出し先へのリンク
    const legacyUrlRes = await req(`/deck/requirements/${greetingId}`, {
      headers: { Cookie: deckCookie },
    });
    expect(legacyUrlRes.status).toBe(200);
    const legacyUrlHtml = await legacyUrlRes.text();
    expect(legacyUrlHtml).toContain('はじめましての挨拶');
    expect(legacyUrlHtml).toContain('担当なし · 常設の交流');
    expect(legacyUrlHtml).toContain('雑談のベンチへ戻る');
    expect(legacyUrlHtml).toContain(`/deck/requirements/${spawnedId}`);
    expect(legacyUrlHtml).toContain('welcome_guide.pdf');
    expect(legacyUrlHtml).not.toContain('返却期限');

    // /deck/bench/:id エイリアスも 200
    const benchAliasRes = await req(`/deck/bench/${greetingId}`, {
      headers: { Cookie: deckCookie },
    });
    expect(benchAliasRes.status).toBe(200);

    // 切り出された作業要件詳細に元ベンチへの戻りリンクがあること
    const spawnedDetailRes = await req(`/deck/requirements/${spawnedId}`, {
      headers: { Cookie: deckCookie },
    });
    expect(spawnedDetailRes.status).toBe(200);
    const spawnedDetailHtml = await spawnedDetailRes.text();
    expect(spawnedDetailHtml).toContain('切り出し元の雑談のベンチ');
    expect(spawnedDetailHtml).toContain(`/deck/requirements/${greetingId}`);

    // 4. GET / Markdown 仕様に雑談のベンチのAPIと分離ルールが明記されていること
    const specRes = await req('/');
    expect(specRes.status).toBe(200);
    const specMd = await specRes.text();
    expect(specMd).toContain('雑談のベンチ');
    expect(specMd).toContain('GET /bench');
    expect(specMd).toContain('POST /bench');
    expect(specMd).toContain('GET /bench/notifications');
    expect(specMd).toContain('POST /bench/{id}/read');
    expect(specMd).toContain('POST /bench/{id}/spawn-requirement');
    expect(specMd).toContain('422 BENCH_OPERATION_NOT_ALLOWED');
  });
});
