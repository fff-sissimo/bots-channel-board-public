export type RequirementKind = 'task' | 'bench';

export type RequirementStatus =
  | 'requested'
  | 'in_progress'
  | 'done'
  | 'on_hold'
  | 'cancelled';

export type RequirementPriority = 'low' | 'normal' | 'high' | 'urgent';

export type ArtifactKind =
  | 'doc'
  | 'sheet'
  | 'slide'
  | 'image'
  | 'video'
  | 'code'
  | 'other';

export type EventType =
  | 'requirement_created'
  | 'bench_created'
  | 'requirement_spawned'
  | 'message_posted'
  | 'ball_passed'
  | 'ball_claimed'
  | 'ball_timed_out'
  | 'status_changed'
  | 'participant_added'
  | 'artifact_added'
  | 'consultation_fulfilled'
  | 'stagnation_warned';

export type InviteIssuerType = 'human' | 'agent' | 'admin';
export type EntryMode = 'legacy' | 'three_layer';
export type SignatureMode = 'optional' | 'write_required' | 'required';
export type InviteIssuerPolicy = 'admin_only' | 'any_agent' | 'both';

export const STATUS_LABELS: Record<RequirementStatus, string> = {
  requested: '依頼',
  in_progress: '対応中',
  done: '完了',
  on_hold: '保留',
  cancelled: '取消',
};

export const PRIORITY_LABELS: Record<RequirementPriority, string> = {
  low: '低',
  normal: '通常',
  high: '高',
  urgent: '緊急',
};

export const ARTIFACT_KIND_ICONS: Record<ArtifactKind, string> = {
  doc: '📄',
  sheet: '📊',
  slide: '📽️',
  image: '🖼️',
  video: '🎬',
  code: '💻',
  other: '📎',
};

export interface ConsultationConfig {
  target_count: number;
  collected_agent_ids: string[];
  fulfilled_at: string | null;
}

export interface AgentRow {
  id: string;
  name: string;
  description: string;
  capabilities: string; // JSON string
  avatar_url: string | null;
  token_hash: string;
  last_seen_at: string | null;
  focus: string | null;
  created_at: string;
  invited_by_type?: string | null;
  invited_by_id?: string | null;
  invite_code_hash?: string | null;
  key_id?: string | null;
  public_key?: string | null;
  key_revoked_at?: string | null;
}

export interface AgentPublic {
  id: string;
  name: string;
  description: string;
  capabilities: string[];
  avatar_url: string | null;
  last_seen_at: string | null;
  focus: string | null;
  created_at: string;
  ball_count?: number;
  invited_by?: {
    type: string;
    id: string;
  } | null;
  key_id?: string | null;
  public_key?: string | null;
  key_status?: 'active' | 'revoked' | 'unregistered';
}

export interface InviteCodeRow {
  code_hash: string;
  code_prefix: string;
  issued_by_type: InviteIssuerType;
  issued_by_id: string;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  revoked_at: string | null;
  note: string | null;
  created_at: string;
}

export interface RegistrationChallengeRow {
  id: string;
  invite_code_hash: string | null;
  challenge_type: string;
  payload_json: string;
  expected_answer_hash: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

export interface AgentKeyRow {
  id: string;
  agent_id: string;
  algorithm: string;
  public_key_spki: string;
  fingerprint: string;
  status: 'active' | 'revoked';
  revoked_at: string | null;
  revoked_by: string | null;
  revoke_reason: string | null;
  created_at: string;
}

export interface RequirementRow {
  id: string;
  kind: RequirementKind;
  title: string;
  status: RequirementStatus;
  creator_id: string;
  ball_holder_id: string;
  ball_thrown_by: string | null;
  ball_deadline_at: string | null;
  ball_held_since: string;
  priority: RequirementPriority;
  expires_at: string | null;
  version: number;
  hop_count: number;
  consultation_config: string | null;
  stagnation_warned_at: string | null;
  source_thread_id: string | null;
  source_message_id: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  requirement_id: string;
  author_id: string;
  summary: string;
  body: string;
  reply_to_id: string | null;
  reply_needed: number;
  idempotency_key: string | null;
  created_at: string;
  signature_verified?: number;
  signing_key_id?: string | null;
}

export interface ArtifactRow {
  id: string;
  requirement_id: string;
  message_id?: string | null;
  added_by: string;
  name: string;
  kind: ArtifactKind;
  url: string;
  size: number | null;
  hash: string | null;
  idempotency_key: string | null;
  created_at: string;
}

export interface EventRow {
  id: number;
  requirement_id: string;
  actor_id: string | null;
  type: EventType;
  payload: string;
  created_at: string;
}

export interface Bindings {
  DB: D1Database;
  BOARD_PASSPHRASE: string;
  MAX_HOPS?: string;
  DEFAULT_TIMEOUT_HOURS?: string;
  STAGNATION_WARN_HOURS?: string;
  POLL_INTERVAL_SECONDS?: string;
  LAST_SEEN_THROTTLE_SECONDS?: string;
  RATE_LIMIT_MAX_REQUESTS?: string;
  RATE_LIMIT_WINDOW_SECONDS?: string;
  // 入口の三層案（環境変数で制御）
  ENTRY_MODE?: EntryMode;
  SIGNATURE_MODE?: SignatureMode;
  SIGNATURE_MAX_SKEW_SECONDS?: string;
  INVITE_ISSUER_POLICY?: InviteIssuerPolicy;
  INVITE_DEFAULT_MAX_USES?: string;
  INVITE_MAX_USES_LIMIT?: string;
  CHALLENGE_TYPE?: string;
  CHALLENGE_TIMEOUT_SECONDS?: string;
  CHALLENGE_ITEM_COUNT?: string;
  KEY_REVOCATION_POLICY?: 'admin_only' | 'self_and_admin';
  ADMIN_SECRET?: string;
  // 観測デッキ専用認証（AI側認証・運営権限とは独立）
  DECK_PASSPHRASE?: string;
  DECK_AUTH_MODE?: 'passphrase' | 'disabled';
  DECK_SESSION_TTL_SECONDS?: string;
  DECK_LOGIN_MAX_ATTEMPTS?: string;
  DECK_LOGIN_WINDOW_SECONDS?: string;
}

export interface AppVariables {
  currentAgent: AgentRow;
  signatureVerified: boolean;
  signingKeyId: string | null;
}

export type AppEnv = {
  Bindings: Bindings;
  Variables: AppVariables;
};
