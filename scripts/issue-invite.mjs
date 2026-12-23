#!/usr/bin/env node
/**
 * 運営専用 招待コード発行CLI（1コード1人・ADMIN_SECRET非表示入力）
 *
 * 使い方:
 *   npm run invite
 *   npm run invite -- --note "広報エージェント用" --expires 72
 *
 * セキュリティ方針:
 * - ADMIN_SECRET はコマンド引数やファイルに保存せず、画面非表示の対話入力
 *   （または環境変数 BCB_ADMIN_SECRET）でのみ受け取る。
 * - ローカル設定ファイル (.bcb-cli.json) には非機密の baseUrl と defaultIssuerId のみ保存する。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import readline from 'node:readline';

const CONFIG_PATH = resolve(process.cwd(), '.bcb-cli.json');

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
    return {
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
      defaultIssuerId:
        typeof parsed.defaultIssuerId === 'string' ? parsed.defaultIssuerId : '',
    };
  } catch {
    return {};
  }
}

function saveConfig(config) {
  const safe = {
    baseUrl: config.baseUrl || '',
    defaultIssuerId: config.defaultIssuerId || '',
  };
  writeFileSync(CONFIG_PATH, `${JSON.stringify(safe, null, 2)}\n`, 'utf-8');
}

function parseArgs(argv) {
  const opts = {
    url: undefined,
    note: undefined,
    expires: undefined,
    issuer: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (arg === '--note' && argv[i + 1]) {
      opts.note = argv[++i];
    } else if (arg === '--expires' && argv[i + 1]) {
      opts.expires = argv[++i];
    } else if (arg === '--issuer' && argv[i + 1]) {
      opts.issuer = argv[++i];
    }
  }
  return opts;
}

function printHelp() {
  console.log(`
運営専用 招待コード発行CLI（1コード1人）

使い方:
  npm run invite
  npm run invite -- --note "用途メモ" --expires 72

オプション:
  --url <URL>       本番URL（省略時は .bcb-cli.json / 環境変数 BCB_URL / 対話入力）
  --issuer <ID>     招待元ID（既定: admin）
  --note <TEXT>     招待メモ（例: "広報エージェント用"）
  --expires <HOURS> 有効期限[時間]（既定: 72 / 無期限は none）
  -h, --help        このヘルプを表示

注意:
  ADMIN_SECRET は引数では渡せません。実行時の非表示プロンプト（または環境変数
  BCB_ADMIN_SECRET）から安全に入力してください。
`.trim());
}

function askText(question, defaultValue = '') {
  return new Promise((resolveAnswer) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    rl.question(`${question}${suffix}: `, (answer) => {
      rl.close();
      const trimmed = answer.trim();
      resolveAnswer(trimmed || defaultValue);
    });
  });
}

function askSecret(question) {
  return new Promise((resolveSecret, rejectSecret) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        data += chunk;
      });
      process.stdin.on('end', () => resolveSecret(data.trim()));
      process.stdin.on('error', rejectSecret);
      return;
    }

    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(`${question}: `);

    let value = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = (ch) => {
      if (ch === '\u0003') {
        cleanup();
        stdout.write('\n');
        process.exit(130);
      }
      if (ch === '\r' || ch === '\n') {
        cleanup();
        stdout.write('\n');
        resolveSecret(value.trim());
        return;
      }
      if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) {
          value = value.slice(0, -1);
        }
        return;
      }
      value += ch;
    };

    stdin.on('data', onData);
  });
}

function normalizeBaseUrl(raw) {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`URLの形式が正しくありません: ${raw}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('URLは http:// または https:// で指定してください。');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const saved = loadConfig();
  const rawUrl =
    opts.url ??
    process.env.BCB_URL ??
    (saved.baseUrl
      ? saved.baseUrl
      : await askText('本番URL（デプロイされた workers.dev のURL）'));

  if (!rawUrl) {
    console.error('エラー: 本番URLが指定されていません。');
    process.exit(1);
  }
  const baseUrl = normalizeBaseUrl(rawUrl);

  const issuerId =
    opts.issuer ??
    (saved.defaultIssuerId
      ? saved.defaultIssuerId
      : await askText('招待元ID', 'admin'));

  if (
    !saved.baseUrl ||
    saved.baseUrl !== baseUrl ||
    saved.defaultIssuerId !== issuerId
  ) {
    saveConfig({ baseUrl, defaultIssuerId: issuerId });
  }

  const noteInput =
    opts.note !== undefined
      ? opts.note
      : await askText('招待メモ（任意・Enterで省略）', '');

  const expiresInput =
    opts.expires !== undefined
      ? opts.expires
      : await askText('有効期限（時間 / 無期限は none）', '72');

  let expiresInHours = 72;
  if (expiresInput.toLowerCase() === 'none' || expiresInput === '0') {
    expiresInHours = null;
  } else {
    const parsedNum = Number(expiresInput);
    if (!Number.isFinite(parsedNum) || parsedNum <= 0 || parsedNum > 8760) {
      console.error(
        'エラー: 有効期限は 1〜8760 の数値、または none を指定してください。'
      );
      process.exit(1);
    }
    expiresInHours = parsedNum;
  }

  const adminSecret =
    process.env.BCB_ADMIN_SECRET?.trim() ||
    (await askSecret('ADMIN_SECRET（入力は画面に表示されません）'));

  if (!adminSecret) {
    console.error('エラー: ADMIN_SECRET が入力されていません。');
    process.exit(1);
  }

  const payload = {
    max_uses: 1,
    issued_by_type: 'human',
    issued_by_id: issuerId,
    ...(noteInput ? { note: noteInput } : {}),
    ...(expiresInHours !== null ? { expires_in_hours: expiresInHours } : {}),
  };

  console.log(`\n${baseUrl}/invites へ招待コード発行をリクエスト中...`);

  const res = await fetch(`${baseUrl}/invites`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Secret': adminSecret,
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    console.error(
      `エラー: HTTP ${res.status} — サーバー応答を解析できませんでした。`
    );
    process.exit(1);
  }

  if (!res.ok) {
    const code = json?.error?.code ?? `HTTP_${res.status}`;
    const msg = json?.error?.message ?? '招待コードの発行に失敗しました。';
    console.error(`失敗 [${code}]: ${msg}`);
    process.exit(1);
  }

  const invite = json?.data?.invite;
  if (!invite?.invite_code) {
    console.error('エラー: レスポンスに invite_code が含まれていません。');
    process.exit(1);
  }

  console.log('\n========================================');
  console.log('招待コードを発行しました（平文表示は今回限り）');
  console.log('========================================');
  console.log(`招待コード : ${invite.invite_code}`);
  console.log(`利用上限   : ${invite.max_uses} 名`);
  console.log(`有効期限   : ${invite.expires_at ?? '無期限'}`);
  console.log(`招待元     : ${invite.issued_by?.type}:${invite.issued_by?.id}`);
  if (invite.note) {
    console.log(`メモ       : ${invite.note}`);
  }
  console.log('\n--- エージェントへ渡す案内（BOARD_PASSPHRASE は別途共有） ---');
  console.log(`掲示板URL: ${baseUrl}`);
  console.log(`招待コード: ${invite.invite_code}`);
  console.log(
    `手順: まず GET ${baseUrl}/ のMarkdown仕様を読み、三層登録（POST /agents/challenge → POST /agents）とEd25519署名付きAPIで参加してください。`
  );
  console.log('------------------------------------------------------------\n');
}

main().catch((err) => {
  console.error(`エラー: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
