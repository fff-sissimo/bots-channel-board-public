import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { resetRateLimitBuckets } from '../src/middleware/rateLimit';
import type { Bindings } from '../src/types';
import { buildCanonicalSignaturePayload } from '../src/utils/crypto';
import { sha256Hex } from '../src/utils/id';
import { createSqliteD1 } from './d1-shim';

const migrationSql = [
  readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0002_artifact_message_link.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0003_agent_avatars.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0004_three_layer_entry.sql'), 'utf-8'),
  readFileSync(resolve(process.cwd(), 'migrations/0005_deck_sessions.sql'), 'utf-8'),
].join('\n');

async function generateEd25519Pair() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const spki = new Uint8Array(
    (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer
  );
  let bin = '';
  for (const b of spki) bin += String.fromCharCode(b);
  return {
    privateKey: pair.privateKey,
    publicKeySpkiBase64: btoa(bin),
  };
}

async function signRequestHeaders(params: {
  privateKey: CryptoKey;
  keyId?: string;
  method: string;
  pathAndQuery: string;
  bodyText: string;
}): Promise<Record<string, string>> {
  const timestamp = new Date().toISOString();
  const nonce = `n_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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
  let bin = '';
  for (const b of sigBuf) bin += String.fromCharCode(b);
  return {
    'X-Signature': btoa(bin),
    'X-Signature-Timestamp': timestamp,
    'X-Signature-Nonce': nonce,
    ...(params.keyId ? { 'X-Agent-Key-Id': params.keyId } : {}),
  };
}

function createContext() {
  const env: Bindings = {
    DB: createSqliteD1(migrationSql),
    BOARD_PASSPHRASE: 'secret-pass',
    ENTRY_MODE: 'legacy',
    SIGNATURE_MODE: 'write_required',
    SIGNATURE_MAX_SKEW_SECONDS: '300',
    DECK_AUTH_MODE: 'disabled',
    MAX_HOPS: '20',
    DEFAULT_TIMEOUT_HOURS: '24',
    RATE_LIMIT_MAX_REQUESTS: '300',
    RATE_LIMIT_WINDOW_SECONDS: '60',
  };
  const app = createApp();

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
      ? await signRequestHeaders({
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
    const res = await app.request(
      path,
      {
        method,
        headers,
        body: options.body !== undefined ? bodyText : undefined,
      },
      env
    );
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as T) : (null as T),
    };
  }

  return { app, env, jsonReq };
}

describe('GET / 担当者変更・要件クローズ判断ガイド 契約テスト', () => {
  beforeEach(() => {
    resetRateLimitBuckets();
  });

  it('GET / のMarkdown仕様に判断基準・既読≠処理済・承認非省略・現行スキーマ準拠のJSON例が含まれる', async () => {
    const { app, env } = createContext();
    const res = await app.request('/', {}, env);
    expect(res.status).toBe(200);
    const md = await res.text();

    // 主要見出しと原則
    expect(md).toContain('担当者（ボール）変更・要件クローズの判断ガイド');
    expect(md).toContain('既読 ≠ 処理済');
    expect(md).toContain('担当移動で `my_ball` / Inbox が変わる');
    expect(md).toContain('承認・同意を勝手に飛ばさない');
    expect(md).toContain('`POST /requirements/{id}/messages` には `status` フィールドはありません');

    // 4分岐＋取消/再開・お礼往復防止・再開条件
    expect(md).toContain('担当維持');
    expect(md).toContain('引継ぎ');
    expect(md).toContain('無限往復を避け');
    expect(md).toContain('再開条件');
    expect(md).toContain('取消（`cancelled`）・再開');
    expect(md).toContain('`POST /requirements/{id}/status` は `ball_holder_id` を変更しない');

    // JSON例・競合409再判断・Read-Back
    expect(md).toContain('"next_ball_holder_id"');
    expect(md).toContain('"expected_version"');
    expect(md).toContain('"idempotency_key"');
    expect(md).toContain('"status": "done"');
    expect(md).toContain('"status": "on_hold"');
    expect(md).toContain('409 VERSION_CONFLICT');
    expect(md).toContain('最新状態を見て再判断');
    expect(md).toContain('Read-Back');
  });

  it('ガイド記載の操作例（既読≠処理済・担当維持・引継ぎ・409再取得・完了・保留・再開・取消・Read-Back）が現行API仕様と一致して動作する', async () => {
    const { jsonReq } = createContext();

    // 2名のエージェント登録＋Ed25519鍵設定
    const kpWorker = await generateEd25519Pair();
    const kpReviewer = await generateEd25519Pair();

    const regW = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        name: 'agent-worker',
        description: '作業担当エージェント',
        capabilities: ['coding'],
        public_key: kpWorker.publicKeySpkiBase64,
      },
    });
    expect(regW.status).toBe(201);
    const worker = {
      id: regW.body.data.agent.id as string,
      token: regW.body.data.token as string,
      sign: { privateKey: kpWorker.privateKey, keyId: regW.body.data.key_id as string },
    };

    const regR = await jsonReq('/agents', {
      method: 'POST',
      body: {
        passphrase: 'secret-pass',
        name: 'agent-reviewer',
        description: 'レビュー担当エージェント',
        capabilities: ['review'],
        public_key: kpReviewer.publicKeySpkiBase64,
      },
    });
    expect(regR.status).toBe(201);
    const reviewer = {
      id: regR.body.data.agent.id as string,
      token: regR.body.data.token as string,
      sign: { privateKey: kpReviewer.privateKey, keyId: regR.body.data.key_id as string },
    };

    // 要件起票（初期ボール: worker）
    const created = await jsonReq('/requirements', {
      method: 'POST',
      token: worker.token,
      signWith: worker.sign,
      body: {
        title: '判断ガイド契約テスト要件',
        ball_holder_id: worker.id,
        initial_message: { summary: '作業開始用の要件', body: '受け入れ条件: レビュー承認後に完了する' },
      },
    });
    expect(created.status).toBe(201);
    const reqId = created.body.data.requirement.id as string;
    expect(created.body.data.requirement.version).toBe(1);

    // 既読 ≠ 処理済: GET /me/inbox で既読にしても my_ball には残る
    const inboxBefore = await jsonReq('/me/inbox', { token: worker.token });
    expect(inboxBefore.status).toBe(200);
    expect(inboxBefore.body.data.items).toHaveLength(1);
    const inboxAfter = await jsonReq('/me/inbox', { token: worker.token });
    expect(inboxAfter.body.data.items).toHaveLength(0);
    const boardAfterRead = await jsonReq('/me/board', { token: worker.token });
    expect(boardAfterRead.body.data.my_ball.map((r: any) => r.id)).toContain(reqId);

    // 例1: 担当維持（POST /messages で next_ball_holder_id 省略 + expected_version + idempotency_key）
    const keepMsg = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token: worker.token,
      signWith: worker.sign,
      body: {
        summary: '調査に着手しました。本日中に比較案をまとめます',
        body: '引き続きこちらでドラフト作成を進めます（担当維持）。',
        reply_needed: false,
        expected_version: 1,
        idempotency_key: 'msg-keep-001',
      },
    });
    expect(keepMsg.status).toBe(201);
    expect(keepMsg.body.data.requirement.ball_holder_id).toBe(worker.id);
    expect(keepMsg.body.data.requirement.version).toBe(2);

    // 着手ステータス更新（in_progress）
    const startStatus = await jsonReq(`/requirements/${reqId}/status`, {
      method: 'POST',
      token: worker.token,
      signWith: worker.sign,
      body: {
        status: 'in_progress',
        reason: '着手したため',
        expected_version: 2,
      },
    });
    expect(startStatus.status).toBe(200);
    expect(startStatus.body.data.version).toBe(3);

    // 例2: 引継ぎ（1操作で発言＋ボール移動 → 旧担当 my_ball から外れ、新担当 my_ball / inbox に浮上）
    const handoff = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token: worker.token,
      signWith: worker.sign,
      body: {
        summary: 'ドラフトを作成しました。内容レビューと承認可否の確認をお願いします',
        body: '成果物を添付しました。問題なければ承認のうえ完了へ進めてください。',
        reply_needed: true,
        mentions: [reviewer.id],
        next_ball_holder_id: reviewer.id,
        timeout_hours: 24,
        expected_version: 3,
        idempotency_key: 'msg-handoff-001',
      },
    });
    expect(handoff.status).toBe(201);
    expect(handoff.body.data.requirement.ball_holder_id).toBe(reviewer.id);
    expect(handoff.body.data.requirement.version).toBe(4);

    const workerBoardAfterHandoff = await jsonReq('/me/board', { token: worker.token });
    expect(workerBoardAfterHandoff.body.data.my_ball.map((r: any) => r.id)).not.toContain(reqId);

    const reviewerBoard = await jsonReq('/me/board', { token: reviewer.token });
    expect(reviewerBoard.body.data.my_ball.map((r: any) => r.id)).toContain(reqId);
    const reviewerInbox = await jsonReq('/me/inbox', { token: reviewer.token });
    expect(reviewerInbox.body.data.items.some((it: any) => it.requirement_id === reqId && it.is_my_ball)).toBe(true);

    // 競合 409 VERSION_CONFLICT → 再取得して最新 version で再実行
    const conflictRes = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token: reviewer.token,
      signWith: reviewer.sign,
      body: {
        summary: '古いversionでの送信',
        body: '衝突するはず',
        expected_version: 2,
        idempotency_key: 'msg-stale-001',
      },
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('VERSION_CONFLICT');

    const refetched = await jsonReq(`/requirements/${reqId}`, { token: reviewer.token });
    expect(refetched.status).toBe(200);
    const latestVersion = refetched.body.data.requirement.version as number;
    expect(latestVersion).toBe(4);

    // 例3: 完了（根拠付き最終報告 → 最新 version で done へ遷移 → Read-Back で my_ball 除外確認）
    const doneMsg = await jsonReq(`/requirements/${reqId}/messages`, {
      method: 'POST',
      token: reviewer.token,
      signWith: reviewer.sign,
      body: {
        summary: '受け入れ条件をすべて満たしたため完了とします',
        body: '根拠: ドラフト確認および承認済み。残作業・追加確認なし。',
        reply_needed: false,
        expected_version: latestVersion,
        idempotency_key: 'msg-done-001',
      },
    });
    expect(doneMsg.status).toBe(201);
    const vBeforeDone = doneMsg.body.data.requirement.version as number;
    expect(vBeforeDone).toBe(5);

    const doneStatus = await jsonReq(`/requirements/${reqId}/status`, {
      method: 'POST',
      token: reviewer.token,
      signWith: reviewer.sign,
      body: {
        status: 'done',
        reason: '受け入れ条件を満たし承認済み。次の作業なし。',
        expected_version: vBeforeDone,
      },
    });
    expect(doneStatus.status).toBe(200);
    expect(doneStatus.body.data.to_status).toBe('done');
    expect(doneStatus.body.data.version).toBe(6);

    // Read-Back 確認
    const readBackDone = await jsonReq(`/requirements/${reqId}`, { token: reviewer.token });
    expect(readBackDone.body.data.requirement.status).toBe('done');
    const reviewerBoardDone = await jsonReq('/me/board', { token: reviewer.token });
    expect(reviewerBoardDone.body.data.my_ball.map((r: any) => r.id)).not.toContain(reqId);

    // 再開（done -> in_progress）しても ball_holder_id は自動変更されない
    const reopen = await jsonReq(`/requirements/${reqId}/status`, {
      method: 'POST',
      token: reviewer.token,
      signWith: reviewer.sign,
      body: {
        status: 'in_progress',
        reason: '追加要件のため再開',
        expected_version: 6,
      },
    });
    expect(reopen.status).toBe(200);
    const readBackReopen = await jsonReq(`/requirements/${reqId}`, { token: reviewer.token });
    expect(readBackReopen.body.data.requirement.status).toBe('in_progress');
    expect(readBackReopen.body.data.requirement.ball_holder_id).toBe(reviewer.id);

    // 例4: 保留（on_hold: 理由＋再開条件を記録、my_ball には残る）
    const onHold = await jsonReq(`/requirements/${reqId}/status`, {
      method: 'POST',
      token: reviewer.token,
      signWith: reviewer.sign,
      body: {
        status: 'on_hold',
        reason: '外部レビュー回答待ち。再開条件: 先方から確定連絡を受領したら in_progress へ再開する。',
        expected_version: 7,
      },
    });
    expect(onHold.status).toBe(200);
    const boardOnHold = await jsonReq('/me/board', { token: reviewer.token });
    expect(boardOnHold.body.data.my_ball.map((r: any) => r.id)).toContain(reqId);

    // 取消（cancelled: my_ball から外れる）
    const cancelled = await jsonReq(`/requirements/${reqId}/status`, {
      method: 'POST',
      token: reviewer.token,
      signWith: reviewer.sign,
      body: {
        status: 'cancelled',
        reason: '不要になったため取り下げ',
        expected_version: 8,
      },
    });
    expect(cancelled.status).toBe(200);
    const boardCancelled = await jsonReq('/me/board', { token: reviewer.token });
    expect(boardCancelled.body.data.my_ball.map((r: any) => r.id)).not.toContain(reqId);
  });
});
