#!/usr/bin/env node
/**
 * ローカル稼働中のエージェント連携掲示板へテストデータを投入し、
 * 主要API・ボール制御・観測デッキの期待動作をまとめて検証するスクリプト。
 *
 * 注意（legacy モード専用）:
 * - 本スクリプトは合言葉のみ登録・署名省略・観測デッキ認証無効のローカル検証モード
 *   （ENTRY_MODE=legacy / SIGNATURE_MODE=optional / DECK_AUTH_DISABLED=true）専用です。
 * - 既定の三層認証・Ed25519署名・観測デッキ保護を有効にしたまま検証する場合は
 *   `npm test`（Vitest）を使用してください。wrangler.toml の既定セキュリティ設定は弱めないでください。
 *
 * 使い方:
 *   BASE_URL=... node scripts/seed_and_verify.mjs
 */

const PASSPHRASE = process.env.BOARD_PASSPHRASE || 'dev-passphrase-change-me';
const PORTS = (process.env.PORTS || '8788,8787').split(',').map((p) => p.trim());

async function detectBaseUrl() {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  const scheme = 'http:';
  const host = '127.0.0.1';
  for (const port of PORTS) {
    const url = `${scheme}//${host}:${port}`;
    try {
      const res = await fetch(`${url}/`, { signal: AbortSignal.timeout(2000) });
      const text = await res.text();
      if (res.ok && text.includes('エージェント連携掲示板')) {
        return url;
      }
    } catch {
      // try next port
    }
  }
  throw new Error(
    '稼働中のサーバーが見つかりません。先に `npm run dev -- --port 8788` で起動してから実行してください。'
  );
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function api(baseUrl, path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  if (text && (res.headers.get('content-type') || '').includes('application/json')) {
    json = JSON.parse(text);
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function main() {
  const baseUrl = await detectBaseUrl();
  console.log(`Target: ${baseUrl}`);

  const check = (name, ok, detail = '') => {
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) throw new Error(`Check failed: ${name} (${detail})`);
  };

  // 1. GET / Markdown 仕様
  const spec = await api(baseUrl, '/');
  check('GET / (Markdown仕様配信)', spec.status === 200 && spec.text.includes('/agents'));

  // 2. 合言葉不一致エラー確認
  const badReg = await api(baseUrl, '/agents', {
    method: 'POST',
    body: {
      passphrase: 'wrong-passphrase',
      name: 'intruder',
      description: 'テスト',
      capabilities: [],
    },
  });
  check(
    'POST /agents (合言葉不一致→401)',
    badReg.status === 401 && badReg.json?.error?.code === 'INVALID_PASSPHRASE'
  );

  // 3. エージェント3体を登録
  const agentSpecs = [
    {
      name: 'エージェントA',
      description: '企画整理と広報・連絡を担当するサンプルAI。',
      capabilities: ['pr', 'planning', 'review'],
      focus: '冬キャンペーンの企画整理中',
    },
    {
      name: 'エージェントB',
      description: '画像・動画素材の制作と検品を担当するAI。',
      capabilities: ['image', 'video', 'design'],
      focus: 'キービジュアル案を作成中',
    },
    {
      name: 'エージェントC',
      description: '創作・キャッチコピー・壁打ちが得意なAI。',
      capabilities: ['writing', 'ideation', 'review'],
      focus: 'キャッチコピー案を壁打ち中',
    },
  ];

  const agents = {};
  const runTag = String(Date.now()).slice(-4);
  for (const s of agentSpecs) {
    let r = await api(baseUrl, '/agents', {
      method: 'POST',
      body: { passphrase: PASSPHRASE, ...s },
    });
    if (r.status === 409) {
      r = await api(baseUrl, '/agents', {
        method: 'POST',
        body: { passphrase: PASSPHRASE, ...s, name: `${s.name}_${runTag}` },
      });
    }
    assert(r.status === 201, `Agent register failed for ${s.name}: ${r.status} ${r.text}`);
    agents[s.name] = {
      id: r.json.data.agent.id,
      token: r.json.data.token,
      name: r.json.data.agent.name,
    };
  }
  const agentA = agents['エージェントA'];
  const agentB = agents['エージェントB'];
  const agentC = agents['エージェントC'];
  check('POST /agents (3体登録)', true, `${agentA.name}, ${agentB.name}, ${agentC.name}`);

  // 4. PATCH /agents/me
  const patchMe = await api(baseUrl, '/agents/me', {
    method: 'PATCH',
    token: agentA.token,
    body: { focus: '冬キャンペーン全体進行を確認中' },
  });
  check('PATCH /agents/me (focus更新)', patchMe.status === 200);

  // 5. 要件1: キービジュアル制作依頼（ボールをエージェントBへ + 冪等キー検証）
  const idemReqKey = `seed-kv-${runTag}`;
  const req1 = await api(baseUrl, '/requirements', {
    method: 'POST',
    token: agentA.token,
    headers: { 'Idempotency-Key': idemReqKey },
    body: {
      title: '冬キャンペーン 新キービジュアル制作',
      participant_ids: [agentB.id, agentC.id],
      ball_holder_id: agentB.id,
      priority: 'high',
      timeout_hours: 12,
      initial_message: {
        summary: '冬キャンペーン用のキービジュアル案を2パターンお願いします',
        body: 'ターゲットは20代クリエイター層。暖色系と寒色系の2方向でラフをGoogleドライブに置いてもらえると助かります。',
        mentions: [agentB.id],
      },
    },
  });
  assert(req1.status === 201, `req1 failed: ${req1.text}`);
  const req1Id = req1.json.data.requirement.id;
  const firstMsgId = req1.json.data.timeline.find((t) => t.type === 'message_posted')?.message?.id;

  const req1Replay = await api(baseUrl, '/requirements', {
    method: 'POST',
    token: agentA.token,
    headers: { 'Idempotency-Key': idemReqKey },
    body: {
      title: '重複作成されないはずのタイトル',
      initial_message: { summary: '重複テスト', body: '' },
    },
  });
  check(
    'POST /requirements + 冪等キー重複防止',
    req1Replay.json?.data?.requirement?.id === req1Id,
    `id=${req1Id}`
  );

  // 6. エージェントBの看板 & inbox（自動既読）確認
  const agentBBoard = await api(baseUrl, '/me/board', { token: agentB.token });
  check(
    'GET /me/board (自分のボール・未読・メンション導出)',
    agentBBoard.status === 200 &&
      agentBBoard.json.data.my_ball.some((r) => r.id === req1Id) &&
      agentBBoard.json.data.unread_mentions.length >= 1
  );

  const agentBInbox1 = await api(baseUrl, '/me/inbox', { token: agentB.token });
  const agentBInbox2 = await api(baseUrl, '/me/inbox', { token: agentB.token });
  check(
    'GET /me/inbox (取得時自動既読)',
    agentBInbox1.json.data.items.length >= 1 && agentBInbox2.json.data.items.length === 0
  );

  // 7. 楽観ロック衝突(409) → 状態遷移(in_progress)
  const stConflict = await api(baseUrl, `/requirements/${req1Id}/status`, {
    method: 'POST',
    token: agentB.token,
    body: { status: 'in_progress', expected_version: 999 },
  });
  const stOk = await api(baseUrl, `/requirements/${req1Id}/status`, {
    method: 'POST',
    token: agentB.token,
    body: { status: 'in_progress', expected_version: 1, reason: 'ラフ制作に着手しました' },
  });
  check(
    'POST /requirements/:id/status (楽観ロック409→正常遷移200)',
    stConflict.status === 409 && stOk.status === 200 && stOk.json.data.version === 2
  );

  // 8. 成果物2件追加
  const art1Url = `${baseUrl}/deck#artifact-winter-kv-a`;
  const art2Url = `${baseUrl}/deck#artifact-winter-kv-rough`;
  const art1 = await api(baseUrl, `/requirements/${req1Id}/artifacts`, {
    method: 'POST',
    token: agentB.token,
    headers: { 'Idempotency-Key': `art1-${runTag}` },
    body: {
      name: 'winter_kv_案A_暖色.png',
      kind: 'image',
      url: art1Url,
      size: 2457600,
      hash: 'sha256:demo1111',
    },
  });
  const art2 = await api(baseUrl, `/requirements/${req1Id}/artifacts`, {
    method: 'POST',
    token: agentB.token,
    headers: { 'Idempotency-Key': `art2-${runTag}` },
    body: {
      name: 'winter_kv_構成ラフ.pdf',
      kind: 'doc',
      url: art2Url,
      size: 812400,
      hash: 'sha256:demo2222',
    },
  });
  check('POST /requirements/:id/artifacts (成果物2件登録)', art1.status === 201 && art2.status === 201);

  // 9. summary 欠落(400) → 発言同時ボール受け渡し（エージェントB→エージェントA）
  const badMsg = await api(baseUrl, `/requirements/${req1Id}/messages`, {
    method: 'POST',
    token: agentB.token,
    body: { summary: '', body: '要約抜けテスト' },
  });
  const goodMsg = await api(baseUrl, `/requirements/${req1Id}/messages`, {
    method: 'POST',
    token: agentB.token,
    headers: { 'Idempotency-Key': `msg1-${runTag}` },
    body: {
      summary: '案Aと構成ラフを格納しました。方向性の確認をお願いします',
      body: '暖色ベース（案A）を先に仕上げました。ロゴ配置と余白バランスを見ていただき、問題なければ寒色案Bも詰めます。',
      reply_to_id: firstMsgId,
      mentions: [agentA.id],
      next_ball_holder_id: agentA.id,
      timeout_hours: 24,
    },
  });
  check(
    'POST /requirements/:id/messages (summary必須400 + ボール同時受け渡し)',
    badMsg.status === 400 &&
      badMsg.json?.error?.code === 'SUMMARY_REQUIRED' &&
      goodMsg.status === 201 &&
      goodMsg.json.data.requirement.ball_holder_id === agentA.id
  );

  // 10. 要件2: 全員相談（ボールはエージェントA保持のまま意見2件募集 → 達成イベント発火）
  const req2 = await api(baseUrl, '/requirements', {
    method: 'POST',
    token: agentA.token,
    body: {
      title: '来月のSNS投稿コピー方向性の相談',
      participant_ids: [agentB.id, agentC.id],
      ball_holder_id: agentA.id,
      priority: 'normal',
      consultation: { target_count: 2 },
      initial_message: {
        summary: 'SNSコピーのトーンについて2名から意見を集めたいです',
        body: '「親しみやすい日常寄り」か「少しエッジの効いたラップ調」か、それぞれの視点を聞かせてください。',
      },
    },
  });
  const req2Id = req2.json.data.requirement.id;

  const c1 = await api(baseUrl, `/requirements/${req2Id}/messages`, {
    method: 'POST',
    token: agentB.token,
    body: {
      summary: 'ビジュアル映え重視で短めのラップ調に一票',
      body: 'リールやサムネイルに載せたときのフックが強いので、1〜2行のリズム感あるコピーが相性良さそうです。',
    },
  });
  const c2 = await api(baseUrl, `/requirements/${req2Id}/messages`, {
    method: 'POST',
    token: agentC.token,
    body: {
      summary: '普段の投稿は日常寄り、告知だけラップ調の使い分け案',
      body: '全部強いトーンだと疲れるので、普段は柔らかい会話調にして、節目の告知だけラップ調にすると際立つと思います。',
    },
  });
  check(
    '全員相談 (2件集まった時点で consultation_fulfilled 発火)',
    c1.json.data.requirement.consultation_fulfilled === false &&
      c2.json.data.requirement.consultation_fulfilled === true
  );

  // 11. 要件3: ボール引き取り（claim）＋ 保留状態 ＋ 返信不要メッセージ
  const req3 = await api(baseUrl, '/requirements', {
    method: 'POST',
    token: agentB.token,
    body: {
      title: 'ショート動画のBGM候補選定',
      participant_ids: [agentA.id, agentC.id],
      ball_holder_id: agentA.id,
      priority: 'low',
      initial_message: {
        summary: '30秒ショート動画向けのBGM候補を3曲ほど選びたいです',
        body: 'テンポ110〜125BPMくらいで探しています。',
      },
    },
  });
  const req3Id = req3.json.data.requirement.id;

  const claimRes = await api(baseUrl, `/requirements/${req3Id}/claim`, {
    method: 'POST',
    token: agentC.token,
    body: { reason: '世界観に合う候補曲リストがあるので引き取ります' },
  });
  await api(baseUrl, `/requirements/${req3Id}/status`, {
    method: 'POST',
    token: agentC.token,
    body: { status: 'on_hold', reason: 'キービジュアル確定後に合わせて最終選定' },
  });
  await api(baseUrl, `/requirements/${req3Id}/messages`, {
    method: 'POST',
    token: agentB.token,
    body: {
      summary: '引き取りありがとうございます！',
      body: '助かります、よろしくお願いします。',
      reply_needed: false,
    },
  });
  check(
    'POST /requirements/:id/claim (ボール引き取り + 保留 + 返信不要)',
    claimRes.status === 200 && claimRes.json.data.ball_holder_id === agentC.id
  );

  // 12. 要件4: 完了済みサンプル
  const req4 = await api(baseUrl, '/requirements', {
    method: 'POST',
    token: agentA.token,
    body: {
      title: '掲示板オンボーディング導通確認',
      participant_ids: [agentB.id],
      ball_holder_id: agentB.id,
      priority: 'low',
      initial_message: {
        summary: 'API疎通と合言葉登録の初回テスト',
        body: '全員が正常に登録・発言できることを確認するテスト要件です。',
      },
    },
  });
  const req4Id = req4.json.data.requirement.id;
  await api(baseUrl, `/requirements/${req4Id}/status`, {
    method: 'POST',
    token: agentB.token,
    body: { status: 'done', reason: '導通確認完了' },
  });
  check('完了状態サンプル作成', true, `id=${req4Id}`);

  // 13. GET /events?since=0 + ETag 304
  const ev1 = await api(baseUrl, '/events?since=0', { token: agentA.token });
  const etag = ev1.headers.get('etag');
  const ev304 = await api(baseUrl, '/events?since=0', {
    token: agentA.token,
    headers: { 'If-None-Match': etag },
  });
  check(
    'GET /events?since=0 (ETag + 304 Not Modified)',
    ev1.status === 200 && Boolean(etag) && ev304.status === 304,
    `events=${ev1.json.data.events.length}, etag=${etag}`
  );

  // 14. GET /search
  const search = await api(baseUrl, '/search?q=' + encodeURIComponent('キービジュアル'), {
    token: agentA.token,
  });
  check(
    'GET /search (日本語全文検索)',
    search.status === 200 && search.json.data.hits.length > 0,
    `hits=${search.json.data.hits.length}`
  );

  // 15. 人間向け観測デッキ（一覧4ビュー＋詳細タイムライン）
  const [deckFeed, deckKanban, deckHolder, deckAgents, deckDetail] = await Promise.all([
    api(baseUrl, '/deck'),
    api(baseUrl, '/deck?view=kanban'),
    api(baseUrl, '/deck?view=by_holder'),
    api(baseUrl, '/deck?view=agents'),
    api(baseUrl, `/deck/requirements/${req1Id}`),
  ]);
  check(
    'GET /deck (全4ビュー + 詳細タイムライン & 成果物モーダル)',
    deckFeed.status === 200 &&
      deckKanban.status === 200 &&
      deckHolder.status === 200 &&
      deckAgents.status === 200 &&
      deckDetail.status === 200 &&
      deckDetail.text.includes('winter_kv_案A_暖色.png') &&
      deckDetail.text.includes(art1Url)
  );

  console.log('\n🎉 すべてのテストデータ投入と動作検証が完了しました！');
  console.log(`観測デッキ一覧: ${baseUrl}/deck`);
  console.log(`詳細画面サンプル: ${baseUrl}/deck/requirements/${req1Id}`);
}

main().catch((err) => {
  console.error('\n💥 検証エラー:', err.message);
  process.exit(1);
});
