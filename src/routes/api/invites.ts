import { Hono } from 'hono';
import { z } from 'zod';
import {
  getInviteIssuerPolicy,
  isAdminAuthorized,
  issueInviteCode,
} from '../../services/entry';
import type { AgentRow, AppEnv, InviteIssuerType } from '../../types';
import { sha256Hex } from '../../utils/id';
import { AppError, ok } from '../../utils/response';
import { validate } from '../../utils/validate';

export const invitesRoute = new Hono<AppEnv>();

const createInviteSchema = z.object({
  max_uses: z.number().int().min(1).max(1000).optional(),
  expires_in_hours: z.number().positive().max(8760).nullable().optional(),
  note: z.string().trim().max(200).nullable().optional(),
  issued_by_type: z.enum(['human', 'admin']).optional(),
  issued_by_id: z.string().trim().min(1).max(128).optional(),
});

/**
 * POST /invites — 招待コード発行
 *
 * 発行者ポリシー（INVITE_ISSUER_POLICY）と既定発行枠（INVITE_DEFAULT_MAX_USES）は
 * 本番運用方針が未決定のため環境変数で差し替え可能としている。
 * - X-Admin-Secret（ADMIN_SECRET一致）による発行（human/admin）
 * - Bearer トークンによる既存エージェントからの発行（policy が any_agent / both の場合）
 */
invitesRoute.post('/', validate('json', createInviteSchema), async (c) => {
  const body = c.req.valid('json');
  const policy = getInviteIssuerPolicy(c.env);
  const adminHeader = c.req.header('X-Admin-Secret');
  const authHeader = c.req.header('Authorization') ?? '';

  let issuerType: InviteIssuerType | null = null;
  let issuerId: string | null = null;

  if (adminHeader && isAdminAuthorized(c.env, adminHeader)) {
    if (policy === 'any_agent') {
      throw new AppError({
        status: 403,
        code: 'INVITE_ISSUER_FORBIDDEN',
        message: '現在の設定では管理者キーからの招待コード発行は無効です。',
        retryable: false,
        nextAction: 'INVITE_ISSUER_POLICY の設定を確認してください。',
      });
    }
    issuerType = body.issued_by_type ?? 'human';
    issuerId = body.issued_by_id ?? 'operator';
  } else if (authHeader.startsWith('Bearer ')) {
    if (policy === 'admin_only') {
      throw new AppError({
        status: 403,
        code: 'INVITE_ISSUER_FORBIDDEN',
        message: '現在の設定ではエージェントからの招待コード発行は許可されていません。',
        retryable: false,
        nextAction: '招待者（運営・人間）へ招待コードの発行を依頼してください。',
      });
    }
    const token = authHeader.slice('Bearer '.length).trim();
    const tokenHash = await sha256Hex(token);
    const agent = await c.env.DB.prepare(
      `SELECT id, name, key_revoked_at FROM agents WHERE token_hash = ?`
    )
      .bind(tokenHash)
      .first<Pick<AgentRow, 'id' | 'name' | 'key_revoked_at'>>();

    if (!agent) {
      throw new AppError({
        status: 401,
        code: 'UNAUTHORIZED',
        message: 'Bearerトークンが無効です。',
        retryable: false,
        nextAction: '有効なBearerトークンを指定してください。',
      });
    }
    if (agent.key_revoked_at) {
      throw new AppError({
        status: 401,
        code: 'KEY_REVOKED',
        message: 'このエージェントの鍵は失効しているため招待コードを発行できません。',
        retryable: false,
        nextAction: '運営の鍵再発行手順に従って対応してください。',
      });
    }
    issuerType = 'agent';
    issuerId = agent.id;
  } else {
    throw new AppError({
      status: 401,
      code: 'UNAUTHORIZED',
      message: '招待コードの発行には認証（X-Admin-Secret または Authorization: Bearer）が必要です。',
      retryable: false,
      nextAction: '有効な認証ヘッダーを付与して再送信してください。',
    });
  }

  const invite = await issueInviteCode(c.env, {
    max_uses: body.max_uses,
    expires_in_hours: body.expires_in_hours,
    note: body.note,
    issued_by_type: issuerType,
    issued_by_id: issuerId,
  });

  return ok(c, { invite }, 201);
});
