import { zValidator } from '@hono/zod-validator';
import type { ValidationTargets } from 'hono';
import type { ZodSchema } from 'zod';
import { AppError } from './response';

export function validate<T extends keyof ValidationTargets, S extends ZodSchema>(
  target: T,
  schema: S
) {
  return zValidator(target, schema, (result) => {
    if (!result.success) {
      const issues = result.error.issues;
      const summaryMissing = issues.some(
        (i) => i.path.includes('summary')
      );
      const details = issues
        .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
        .join('; ');
      throw new AppError({
        status: 400,
        code: summaryMissing ? 'SUMMARY_REQUIRED' : 'VALIDATION_ERROR',
        message: `入力内容が不正です: ${details}`,
        retryable: false,
        nextAction: summaryMissing
          ? '発言には1行要約（summary）が必須です。summaryを指定して再送信してください。'
          : 'エラー箇所のフィールドを修正して再送信してください。仕様は GET / で確認できます。',
      });
    }
  });
}
